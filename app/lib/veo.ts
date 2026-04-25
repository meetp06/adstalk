import { GoogleGenAI, ThinkingLevel, VideoGenerationReferenceType } from "@google/genai";
import type { VideoGenerationReferenceImage } from "@google/genai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { env } from "./env";

// ─────────────────────────────────────────────────────────────────────────────
// Client
// ─────────────────────────────────────────────────────────────────────────────

function getClient(): GoogleGenAI {
  const apiKey = env.GEMINI_API_KEY ?? env.GOOGLE_GENERATIVE_AI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY or GOOGLE_GENERATIVE_AI_API_KEY is required for video generation");
  }
  return new GoogleGenAI({ apiKey });
}

// ─────────────────────────────────────────────────────────────────────────────
// Rate Limiter — Veo 3 is capped at 2 RPM (paid tier 1)
// ─────────────────────────────────────────────────────────────────────────────

const VEO_RPM = 2;
const VEO_WINDOW_MS = 60_000;
const veoCallTimestamps: number[] = [];

/** Reset rate limiter state — exported for tests only. */
export function _resetRateLimiter(): void {
  veoCallTimestamps.length = 0;
}

async function waitForVeoSlot(): Promise<void> {
  const now = Date.now();
  // Purge timestamps older than the 60s window
  while (veoCallTimestamps.length > 0 && now - veoCallTimestamps[0] > VEO_WINDOW_MS) {
    veoCallTimestamps.shift();
  }

  if (veoCallTimestamps.length >= VEO_RPM) {
    const oldestInWindow = veoCallTimestamps[0];
    const waitMs = oldestInWindow + VEO_WINDOW_MS - now + 1_000; // +1s safety margin
    console.log(`[veo] Rate limit: ${veoCallTimestamps.length}/${VEO_RPM} RPM used, waiting ${(waitMs / 1000).toFixed(0)}s...`);
    await new Promise(resolve => setTimeout(resolve, waitMs));
  }

  veoCallTimestamps.push(Date.now());
}

// ─────────────────────────────────────────────────────────────────────────────
// Reference Images
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Loads a face-edited reference image from assets/reference-images/
 * and returns it formatted for Veo 3.1's referenceImages config.
 *
 * @param slug - Filename slug (e.g., "john-oliver", "seth-meyers", "snl-weekend-update")
 * @returns Reference image config, or null if file not found
 */
function loadReferenceImage(slug: string): VideoGenerationReferenceImage | null {
  const baseDir = path.join(process.cwd(), "assets", "reference-images");
  const extensions = [".png", ".jpeg", ".jpg", ".webp"];

  let imagePath: string | null = null;
  let mimeType = "image/png";

  for (const ext of extensions) {
    const candidate = path.join(baseDir, `${slug}${ext}`);
    if (fs.existsSync(candidate)) {
      imagePath = candidate;
      mimeType = ext === ".jpg" || ext === ".jpeg" ? "image/jpeg"
        : ext === ".webp" ? "image/webp"
        : "image/png";
      break;
    }
  }

  if (!imagePath) {
    console.warn("[veo] Reference image not found for slug:", slug);
    return null;
  }

  const imageBytes = fs.readFileSync(imagePath).toString("base64");
  console.log("[veo] Loaded reference image:", imagePath, `(${(imageBytes.length * 0.75 / 1024).toFixed(0)} KB)`);

  return {
    image: { imageBytes, mimeType },
    referenceType: VideoGenerationReferenceType.ASSET,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Video Generation
// ─────────────────────────────────────────────────────────────────────────────

export interface VideoClipResult {
  videoUrl: string;
  localPath: string;
}

/**
 * Thrown when Veo's RAI content filter blocks video generation.
 * The `reasons` array contains the filter messages from the API.
 */
export class VeoRAIFilterError extends Error {
  reasons: string[];
  constructor(reasons: string[]) {
    super(`RAI filter: ${reasons.join("; ")}`);
    this.name = "VeoRAIFilterError";
    this.reasons = reasons;
  }
}

/**
 * Core video generation call — sends the request, polls, downloads.
 * Retries on 429 rate-limit errors with exponential backoff.
 */
async function callVeo(
  client: GoogleGenAI,
  prompt: string,
  referenceImages: VideoGenerationReferenceImage[] = [],
  maxRetries = 3,
): Promise<VideoClipResult> {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      if (env.COLAB_API_BASE_URL) {
        return await callColabVideo(prompt, referenceImages);
      }
      return await callVeoOnce(client, prompt, referenceImages);
    } catch (err) {
      const is429 = err instanceof Error
        && (err.message.includes("429") || err.message.includes("RESOURCE_EXHAUSTED"));
      if (!is429 || attempt === maxRetries) throw err;

      const backoffMs = 60_000 * (attempt + 1);
      console.log(`[veo] Rate limited (429), retrying in ${backoffMs / 1000}s (attempt ${attempt + 1}/${maxRetries})...`);
      await new Promise(resolve => setTimeout(resolve, backoffMs));
    }
  }

  throw new Error("Unreachable");
}

async function callVeoOnce(
  client: GoogleGenAI,
  prompt: string,
  referenceImages: VideoGenerationReferenceImage[] = [],
): Promise<VideoClipResult> {
  await waitForVeoSlot();
  const label = referenceImages.length > 0 ? "(with reference image)" : "(no reference image)";
  console.log("[veo] Calling Veo 3.1 (veo-3.1-generate-preview)...", label);

  let operation = await client.models.generateVideos({
    model: "veo-3.1-generate-preview",
    prompt,
    config: {
      aspectRatio: "16:9",
      numberOfVideos: 1,
      durationSeconds: 8,
      resolution: "1080p",
      ...(referenceImages.length > 0 ? {
        referenceImages,
        personGeneration: "allow_adult",
      } : {}),
    },
  });
  console.log("[veo] Veo 3.1 request sent successfully");

  let pollCount = 0;
  while (!operation.done) {
    pollCount++;
    console.log("[veo] Polling for completion... attempt", pollCount);
    await new Promise(resolve => setTimeout(resolve, 10000));
    operation = await client.operations.getVideosOperation({ operation });
  }
  console.log("[veo] Generation complete after", pollCount, "polls");

  if (operation.error) {
    console.error("[veo] Generation error:", JSON.stringify(operation.error));
    throw new Error(`Video generation failed: ${JSON.stringify(operation.error)}`);
  }

  const raiFiltered = operation.response?.raiMediaFilteredCount ?? 0;
  const raiReasons = operation.response?.raiMediaFilteredReasons ?? [];
  const generatedVideos = operation.response?.generatedVideos;

  if (raiFiltered > 0 || !generatedVideos || generatedVideos.length === 0) {
    if (raiFiltered > 0) {
      console.warn("[veo] RAI filtered:", raiReasons.join("; "));
      throw new VeoRAIFilterError(raiReasons);
    }
    console.error("[veo] No videos in response:", JSON.stringify(operation.response ?? {}));
    throw new Error("Video generation completed but no videos returned");
  }

  const video = generatedVideos[0];
  const tmpDir = path.join(os.tmpdir(), "interdimensional-cable");
  fs.mkdirSync(tmpDir, { recursive: true });
  const fileName = `clip-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp4`;
  const localPath = path.join(tmpDir, fileName);

  console.log("[veo] Downloading video to:", localPath);
  await client.files.download({ file: video.video!, downloadPath: localPath });
  console.log("[veo] Download complete, size:", fs.statSync(localPath).size, "bytes");

  return { videoUrl: video.video?.uri ?? localPath, localPath };
}

/**
 * Fallback to custom Colab API endpoint for video generation.
 * Expects the API to accept `{ prompt, referenceImages }` and return `{ videoUrl: "..." }`.
 * Adjust payload format here as your Colab API requires.
 */
async function callColabVideo(
  prompt: string,
  referenceImages: VideoGenerationReferenceImage[] = []
): Promise<VideoClipResult> {
  console.log("[colab] Calling custom Colab API for video generation...");
  const body = {
    prompt,
    referenceImages: referenceImages.map(r => r.image?.imageBytes) // Pass base64 strings if needed
  };

  const response = await fetch(`${env.COLAB_API_BASE_URL}/generate-video`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(env.COLAB_API_KEY ? { "Authorization": `Bearer ${env.COLAB_API_KEY}` } : {})
    },
    body: JSON.stringify(body)
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Colab API error: ${response.status} ${errText}`);
  }

  const data = await response.json() as { videoUrl: string };
  if (!data.videoUrl) {
    throw new Error("Colab API didn't return a videoUrl. You might need to adjust the parser.");
  }
  
  // Resolve relative URLs (e.g. /files/clip.mp4) against the Colab base URL
  let fullVideoUrl = data.videoUrl;
  if (fullVideoUrl.startsWith("/")) {
    fullVideoUrl = `${env.COLAB_API_BASE_URL}${fullVideoUrl}`;
  }

  console.log("[colab] Downloading video from:", fullVideoUrl);
  const videoBufferResponse = await fetch(fullVideoUrl);
  const videoBuffer = await videoBufferResponse.arrayBuffer();
  
  const tmpDir = path.join(os.tmpdir(), "interdimensional-cable");
  fs.mkdirSync(tmpDir, { recursive: true });
  const fileName = `colab-clip-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp4`;
  const localPath = path.join(tmpDir, fileName);
  fs.writeFileSync(localPath, Buffer.from(videoBuffer));
  console.log("[colab] Video saved to:", localPath, `(${videoBuffer.byteLength} bytes)`);

  return { videoUrl: fullVideoUrl, localPath };
}

/**
 * Generates a video clip using Google's Veo 3.1 model.
 * Produces 8-second 1080p clips with natively generated audio.
 *
 * @param prompt - The video generation prompt
 * @param referenceImageSlug - Optional slug for a face-edited reference image in assets/reference-images/
 */
export async function generateVideoClip(
  prompt: string,
  referenceImageSlug?: string,
): Promise<VideoClipResult> {
  console.log("[veo] generateVideoClip called, prompt length:", prompt.length, "refImage:", referenceImageSlug ?? "none");
  const client = getClient();

  const referenceImages: VideoGenerationReferenceImage[] = [];
  if (referenceImageSlug) {
    const refImage = loadReferenceImage(referenceImageSlug);
    if (refImage) {
      referenceImages.push(refImage);
    }
  }

  return callVeo(client, prompt, referenceImages);
}

/**
 * Generates a video clip using Veo 3.1's interpolation mode.
 * Takes a start frame and end frame image, and generates an 8-second clip
 * that transitions between them while following the prompt.
 *
 * Used for frame chaining: the framing clip's first/last frames are passed
 * as anchors to maintain visual consistency across content clips.
 *
 * @param prompt - The video generation prompt
 * @param firstFramePath - Path to the PNG for the starting frame
 * @param lastFramePath - Path to the PNG for the ending frame
 */
export async function generateVideoClipInterpolated(
  prompt: string,
  firstFramePath: string,
  lastFramePath: string,
): Promise<VideoClipResult> {
  console.log("[veo] generateVideoClipInterpolated called, prompt length:", prompt.length);
  const client = getClient();

  const firstFrameBytes = fs.readFileSync(firstFramePath).toString("base64");
  const lastFrameBytes = fs.readFileSync(lastFramePath).toString("base64");

  console.log("[veo] First frame:", `(${(firstFrameBytes.length * 0.75 / 1024).toFixed(0)} KB)`,
    "Last frame:", `(${(lastFrameBytes.length * 0.75 / 1024).toFixed(0)} KB)`);

  return callVeoInterpolated(client, prompt, firstFrameBytes, lastFrameBytes);
}

/**
 * Core interpolation call — image-to-video with start and end frames.
 * Retries on 429 rate-limit errors with exponential backoff.
 */
async function callVeoInterpolated(
  client: GoogleGenAI,
  prompt: string,
  firstFrameBytes: string,
  lastFrameBytes: string,
  maxRetries = 3,
): Promise<VideoClipResult> {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      if (env.COLAB_API_BASE_URL) {
        return await callColabVideoInterpolated(prompt, firstFrameBytes, lastFrameBytes);
      }
      return await callVeoInterpolatedOnce(client, prompt, firstFrameBytes, lastFrameBytes);
    } catch (err) {
      const is429 = err instanceof Error
        && (err.message.includes("429") || err.message.includes("RESOURCE_EXHAUSTED"));
      if (!is429 || attempt === maxRetries) throw err;

      const backoffMs = 60_000 * (attempt + 1);
      console.log(`[veo] Rate limited (429), retrying in ${backoffMs / 1000}s (attempt ${attempt + 1}/${maxRetries})...`);
      await new Promise(resolve => setTimeout(resolve, backoffMs));
    }
  }

  throw new Error("Unreachable");
}

async function callVeoInterpolatedOnce(
  client: GoogleGenAI,
  prompt: string,
  firstFrameBytes: string,
  lastFrameBytes: string,
): Promise<VideoClipResult> {
  await waitForVeoSlot();
  console.log("[veo] Calling Veo 3.1 (interpolation mode — start + end frames)...");

  let operation = await client.models.generateVideos({
    model: "veo-3.1-generate-preview",
    prompt,
    image: {
      imageBytes: firstFrameBytes,
      mimeType: "image/png",
    },
    config: {
      aspectRatio: "16:9",
      numberOfVideos: 1,
      durationSeconds: 8,
      resolution: "1080p",
      personGeneration: "allow_adult",
      lastFrame: {
        imageBytes: lastFrameBytes,
        mimeType: "image/png",
      },
    },
  });
  console.log("[veo] Veo 3.1 interpolation request sent successfully");

  let pollCount = 0;
  while (!operation.done) {
    pollCount++;
    console.log("[veo] Polling for completion... attempt", pollCount);
    await new Promise(resolve => setTimeout(resolve, 10000));
    operation = await client.operations.getVideosOperation({ operation });
  }
  console.log("[veo] Generation complete after", pollCount, "polls");

  if (operation.error) {
    console.error("[veo] Generation error:", JSON.stringify(operation.error));
    throw new Error(`Video generation failed: ${JSON.stringify(operation.error)}`);
  }

  const raiFiltered2 = operation.response?.raiMediaFilteredCount ?? 0;
  const raiReasons2 = operation.response?.raiMediaFilteredReasons ?? [];
  const generatedVideos = operation.response?.generatedVideos;

  if (raiFiltered2 > 0 || !generatedVideos || generatedVideos.length === 0) {
    if (raiFiltered2 > 0) {
      console.warn("[veo] RAI filtered (interpolation):", raiReasons2.join("; "));
      throw new VeoRAIFilterError(raiReasons2);
    }
    console.error("[veo] No videos in response:", JSON.stringify(operation.response ?? {}));
    throw new Error("Video generation completed but no videos returned");
  }

  const video = generatedVideos[0];
  const tmpDir = path.join(os.tmpdir(), "interdimensional-cable");
  fs.mkdirSync(tmpDir, { recursive: true });
  const fileName = `clip-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp4`;
  const localPath = path.join(tmpDir, fileName);

  console.log("[veo] Downloading video to:", localPath);
  await client.files.download({ file: video.video!, downloadPath: localPath });
  console.log("[veo] Download complete, size:", fs.statSync(localPath).size, "bytes");

  return { videoUrl: video.video?.uri ?? localPath, localPath };
}

/**
 * Fallback to custom Colab API for interpolated video generation.
 */
async function callColabVideoInterpolated(
  prompt: string,
  firstFrameBytes: string,
  lastFrameBytes: string
): Promise<VideoClipResult> {
  console.log("[colab] Calling custom Colab API for interpolated video generation...");
  const body = {
    prompt,
    firstFrame: firstFrameBytes,
    lastFrame: lastFrameBytes
  };

  const response = await fetch(`${env.COLAB_API_BASE_URL}/generate-video-interpolated`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(env.COLAB_API_KEY ? { "Authorization": `Bearer ${env.COLAB_API_KEY}` } : {})
    },
    body: JSON.stringify(body)
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Colab API error: ${response.status} ${errText}`);
  }

  const data = await response.json() as { videoUrl: string };
  if (!data.videoUrl) {
    throw new Error("Colab API didn't return a videoUrl.");
  }
  
  let fullVideoUrl = data.videoUrl;
  if (fullVideoUrl.startsWith("/")) {
    fullVideoUrl = `${env.COLAB_API_BASE_URL}${fullVideoUrl}`;
  }

  const videoBufferResponse = await fetch(fullVideoUrl);
  const videoBuffer = await videoBufferResponse.arrayBuffer();
  
  const tmpDir = path.join(os.tmpdir(), "interdimensional-cable");
  fs.mkdirSync(tmpDir, { recursive: true });
  const fileName = `colab-clip-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp4`;
  const localPath = path.join(tmpDir, fileName);
  fs.writeFileSync(localPath, Buffer.from(videoBuffer));

  return { videoUrl: data.videoUrl, localPath };
}

/**
 * Generate text using Gemini LLM for research and scripting.
 * When `useGoogleSearch` is true, enables Grounding with Google Search
 * so the model can fetch real-time information to improve accuracy.
 */
export async function generateText(
  prompt: string,
  systemInstruction?: string,
  useGoogleSearch = false,
): Promise<string> {
  console.log("[gemini] generateText called, prompt length:", prompt.length, "| googleSearch:", useGoogleSearch);
  
  if (env.COLAB_API_BASE_URL) {
    console.log("[colab] Routing request to custom Colab OpenAI endpoint...");
    return await generateTextColab(prompt, systemInstruction);
  }

  const client = getClient();

  const response = await client.models.generateContent({
    model: "gemini-2.5-flash",
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    config: {
      systemInstruction: systemInstruction ? { parts: [{ text: systemInstruction }] } : undefined,
      temperature: 0.9,
      maxOutputTokens: 8192,
      ...(useGoogleSearch ? { tools: [{ googleSearch: {} }] } : {}),
    },
  });

  const text = response.text;
  if (!text) {
    console.error("[gemini] Empty response, full response:", JSON.stringify(response));
    throw new Error("Gemini returned empty response");
  }

  if (useGoogleSearch) {
    const metadata = response.candidates?.[0]?.groundingMetadata;
    const searchCount = metadata?.webSearchQueries?.length ?? 0;
    console.log("[gemini] Google Search grounding used:", searchCount, "search queries");
    if (metadata?.webSearchQueries) {
      metadata.webSearchQueries.forEach((q: string, i: number) => console.log(`  [${i + 1}] "${q}"`));
    }
  }

  console.log("[gemini] Response received,", text.length, "chars");
  return text;
}

/**
 * Fallback to an OpenAI-compatible text generation API on Colab.
 * E.g., vLLM or text-generation-webui
 */
async function generateTextColab(prompt: string, systemInstruction?: string): Promise<string> {
  const url = `${env.COLAB_API_BASE_URL}/v1/chat/completions`;
  const messages = [];

  if (systemInstruction) {
    messages.push({ role: "system", content: systemInstruction });
  }
  messages.push({ role: "user", content: prompt });

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(env.COLAB_API_KEY ? { "Authorization": `Bearer ${env.COLAB_API_KEY}` } : {})
    },
    body: JSON.stringify({
      model: "open-source-model", // Or dynamic
      messages,
      temperature: 0.9,
      max_tokens: 8192
    })
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`Colab LLM error: ${response.status} ${err}`);
  }

  const data = await response.json();
  const text = data.choices?.[0]?.message?.content;
  if (!text) {
    throw new Error("Colab LLM didn't return text in OpenAI format.");
  }

  return text;
}
