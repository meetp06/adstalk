"""
Interdimensional Cable — Google Colab GPU Inference Server (v2)
3 endpoints: LLM, Video Gen, TTS — exposed via ngrok
"""

import asyncio
import base64
import gc
import io
import json
import logging
import os
import tempfile
import time
import uuid
from typing import Optional

import edge_tts
import imageio
import torch
import uvicorn
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("colab-server")

# Enable HuggingFace download progress bars
os.environ["HF_HUB_ENABLE_HF_TRANSFER"] = "0"
try:
    from huggingface_hub import logging as hf_logging
    hf_logging.set_verbosity_info()
except ImportError:
    pass


def print_progress(msg: str):
    print(f"\n{'='*60}")
    print(f"  ⏳ {msg}")
    print(f"{'='*60}\n")


# ─── Configuration ────────────────────────────────────────────────────

LLM_MODEL_ID = "Qwen/Qwen2.5-7B-Instruct"  # Very stable, great quality
VIDEO_MODEL_ID = "THUDM/CogVideoX-2b"       # 2B version = faster, less VRAM

OUTPUT_DIR = "/content/generated"
os.makedirs(OUTPUT_DIR, exist_ok=True)

# ─── FastAPI App ──────────────────────────────────────────────────────

app = FastAPI(title="Interdimensional Cable - Colab Inference Server")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ─── Model Management ────────────────────────────────────────────────

_llm_model = None
_llm_tokenizer = None
_video_pipe = None


def clear_gpu():
    global _llm_model, _llm_tokenizer, _video_pipe
    if _llm_model is not None:
        del _llm_model
        _llm_model = None
    if _llm_tokenizer is not None:
        del _llm_tokenizer
        _llm_tokenizer = None
    if _video_pipe is not None:
        del _video_pipe
        _video_pipe = None
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
        torch.cuda.synchronize()
    logger.info(f"GPU memory freed. Allocated: {torch.cuda.memory_allocated() / 1e9:.1f} GB")


def load_llm():
    global _llm_model, _llm_tokenizer
    if _llm_model is not None:
        return _llm_model, _llm_tokenizer

    if _video_pipe is not None:
        print_progress("Unloading video model to free VRAM for LLM...")
        clear_gpu()

    print_progress(f"Loading LLM: {LLM_MODEL_ID}...")
    from transformers import AutoModelForCausalLM, AutoTokenizer

    _llm_tokenizer = AutoTokenizer.from_pretrained(
        LLM_MODEL_ID, trust_remote_code=True
    )
    print("  ✅ Tokenizer loaded")

    _llm_model = AutoModelForCausalLM.from_pretrained(
        LLM_MODEL_ID,
        torch_dtype=torch.bfloat16,
        device_map="auto",
        trust_remote_code=True,
    )
    print(f"  ✅ LLM ready! GPU: {torch.cuda.memory_allocated() / 1e9:.1f} GB")
    return _llm_model, _llm_tokenizer


def load_video_model():
    global _video_pipe
    if _video_pipe is not None:
        return _video_pipe

    if _llm_model is not None:
        print_progress("Unloading LLM to free VRAM for video model...")
        clear_gpu()

    print_progress(f"Loading video model: {VIDEO_MODEL_ID}...")
    from diffusers import CogVideoXPipeline

    _video_pipe = CogVideoXPipeline.from_pretrained(
        VIDEO_MODEL_ID,
        torch_dtype=torch.float16,
    )
    print("  ✅ Model downloaded")

    print_progress("Moving to GPU + optimizing...")
    _video_pipe.enable_model_cpu_offload()
    _video_pipe.vae.enable_tiling()
    print(f"  ✅ Video model ready! GPU: {torch.cuda.memory_allocated() / 1e9:.1f} GB")
    return _video_pipe


# ─── Endpoint 1: Chat Completions (OpenAI-compatible) ────────────────

class ChatMessage(BaseModel):
    role: str
    content: str

class ChatCompletionRequest(BaseModel):
    model: str = "open-source-model"
    messages: list[ChatMessage]
    temperature: float = 0.9
    max_tokens: int = 4096


@app.post("/v1/chat/completions")
async def chat_completions(request: ChatCompletionRequest):
    try:
        model, tokenizer = load_llm()
        messages = [{"role": m.role, "content": m.content} for m in request.messages]

        input_text = tokenizer.apply_chat_template(
            messages, tokenize=False, add_generation_prompt=True
        )
        inputs = tokenizer(input_text, return_tensors="pt").to(model.device)

        with torch.no_grad():
            outputs = model.generate(
                **inputs,
                max_new_tokens=min(request.max_tokens, 4096),
                temperature=max(request.temperature, 0.01),
                do_sample=True,
                top_p=0.95,
                repetition_penalty=1.1,
            )

        new_tokens = outputs[0][inputs["input_ids"].shape[-1]:]
        response_text = tokenizer.decode(new_tokens, skip_special_tokens=True).strip()
        logger.info(f"LLM generated {len(response_text)} chars")

        return {
            "id": f"chatcmpl-{uuid.uuid4().hex[:8]}",
            "object": "chat.completion",
            "created": int(time.time()),
            "model": request.model,
            "choices": [{
                "index": 0,
                "message": {"role": "assistant", "content": response_text},
                "finish_reason": "stop",
            }],
            "usage": {
                "prompt_tokens": inputs["input_ids"].shape[-1],
                "completion_tokens": len(new_tokens),
                "total_tokens": inputs["input_ids"].shape[-1] + len(new_tokens),
            },
        }
    except Exception as e:
        logger.error(f"LLM error: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail=str(e))


# ─── Endpoint 2: Video Generation ────────────────────────────────────

class VideoGenerationRequest(BaseModel):
    prompt: str
    referenceImages: Optional[list[str]] = None
    num_frames: int = 49
    guidance_scale: float = 6.0
    num_inference_steps: int = 50


@app.post("/generate-video")
async def generate_video(request: VideoGenerationRequest):
    try:
        logger.info(f"Video request: {request.prompt[:80]}...")
        pipe = load_video_model()

        with torch.no_grad():
            result = pipe(
                prompt=request.prompt,
                num_frames=request.num_frames,
                guidance_scale=request.guidance_scale,
                num_inference_steps=request.num_inference_steps,
                generator=torch.Generator(device="cuda").manual_seed(
                    int(time.time()) % 2**32
                ),
            )
            video_frames = result.frames[0]

        filename = f"clip-{int(time.time())}-{uuid.uuid4().hex[:6]}.mp4"
        filepath = os.path.join(OUTPUT_DIR, filename)

        writer = imageio.get_writer(filepath, fps=8, codec="libx264", quality=8)
        for frame in video_frames:
            import numpy as np
            if hasattr(frame, "numpy"):
                frame = frame.numpy()
            if isinstance(frame, np.ndarray) and frame.max() <= 1.0:
                frame = (frame * 255).astype("uint8")
            writer.append_data(frame)
        writer.close()

        logger.info(f"Video saved: {filepath} ({os.path.getsize(filepath) / 1024:.0f} KB)")
        return {"videoUrl": f"/files/{filename}", "frames": len(video_frames)}

    except Exception as e:
        logger.error(f"Video error: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail=str(e))


# ─── Endpoint 2b: Interpolated Video (fallback to standard) ──────────

class VideoInterpolationRequest(BaseModel):
    prompt: str
    firstFrame: Optional[str] = None
    lastFrame: Optional[str] = None

@app.post("/generate-video-interpolated")
async def generate_video_interpolated(request: VideoInterpolationRequest):
    logger.info("Interpolated video requested — using standard generation")
    return await generate_video(VideoGenerationRequest(prompt=request.prompt))


# ─── Endpoint 3: TTS (edge-tts, free, no GPU) ────────────────────────

class TtsRequest(BaseModel):
    text: str
    hosts: Optional[list[dict]] = None
    targetLang: Optional[str] = None

VOICE_MAP = {
    "John Oliver": "en-GB-RyanNeural",
    "Seth Meyers": "en-US-GuyNeural",
    "Colin Jost": "en-US-JasonNeural",
    "Michael Che": "en-US-DavisNeural",
}
LANG_VOICE_MAP = {
    "es": "es-ES-AlvaroNeural", "fr": "fr-FR-HenriNeural",
    "de": "de-DE-ConradNeural", "pt": "pt-BR-AntonioNeural",
    "ja": "ja-JP-KeitaNeural",  "en": "en-US-GuyNeural",
}
FALLBACK_VOICE = "en-US-GuyNeural"


@app.post("/generate-tts")
async def generate_tts(request: TtsRequest):
    try:
        voice = FALLBACK_VOICE
        if request.targetLang and request.targetLang in LANG_VOICE_MAP:
            voice = LANG_VOICE_MAP[request.targetLang]
        elif request.hosts and len(request.hosts) > 0:
            voice = VOICE_MAP.get(request.hosts[0].get("name", ""), FALLBACK_VOICE)

        logger.info(f"TTS: {len(request.text)} chars, voice={voice}")
        communicate = edge_tts.Communicate(request.text, voice)
        filename = f"tts-{int(time.time())}-{uuid.uuid4().hex[:6]}.wav"
        filepath = os.path.join(OUTPUT_DIR, filename)
        await communicate.save(filepath)

        with open(filepath, "rb") as f:
            audio_base64 = base64.b64encode(f.read()).decode("utf-8")

        logger.info(f"TTS saved: {os.path.getsize(filepath) / 1024:.0f} KB")
        return {"audioBase64": audio_base64, "audioUrl": f"/files/{filename}"}
    except Exception as e:
        logger.error(f"TTS error: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail=str(e))


# ─── File serving ─────────────────────────────────────────────────────

@app.get("/files/{filename}")
async def serve_file(filename: str):
    filepath = os.path.join(OUTPUT_DIR, filename)
    if not os.path.exists(filepath):
        raise HTTPException(status_code=404, detail="File not found")
    return FileResponse(filepath)


# ─── Health check ─────────────────────────────────────────────────────

@app.get("/")
async def health():
    gpu = {}
    if torch.cuda.is_available():
        gpu = {
            "gpu": torch.cuda.get_device_name(0),
            "vram_total_gb": round(torch.cuda.get_device_properties(0).total_mem / 1e9, 1),
            "vram_used_gb": round(torch.cuda.memory_allocated() / 1e9, 1),
        }
    return {"status": "ok", "service": "Interdimensional Cable Colab Server", **gpu}


# ─── Start server (call from Cell 4) ─────────────────────────────────

def start_server():
    import nest_asyncio
    nest_asyncio.apply()
    from pyngrok import ngrok

    port = 8000
    public_url = ngrok.connect(port, "http")
    print(f"\n{'='*60}")
    print(f"  🚀 Server starting on port {port}")
    print(f"  🌐 ngrok URL: {public_url}")
    print(f"")
    print(f"  👉 Copy to .env.local:")
    print(f"  COLAB_API_BASE_URL={public_url}")
    print(f"{'='*60}\n")

    config = uvicorn.Config(app, host="0.0.0.0", port=port)
    server = uvicorn.Server(config)
    loop = asyncio.get_event_loop()
    loop.run_until_complete(server.serve())

# Do NOT auto-start — run start_server() from the next cell
