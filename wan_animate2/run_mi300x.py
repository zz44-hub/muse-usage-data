
import os, sys, time, traceback, subprocess, shutil
sys.path.insert(0, "/mnt/workspace/wan/DiffSynth-Studio")
sys.path.insert(0, "/tmp/work/DiffSynth-Studio")
os.environ['HF_HUB_ENABLE_HF_TRANSFER'] = '1'
PY = sys.executable

BASE = "/mnt/workspace/wan" if os.path.isdir("/mnt/workspace") else "{BASE}"
os.makedirs(BASE, exist_ok=True)
LOG = os.path.join(BASE, "run.log")
def log(*a):
    msg = f"[{time.strftime('%H:%M:%S')}] " + " ".join(str(x) for x in a)
    print(msg, flush=True)
    with open(LOG, "a") as f:
        f.write(msg + "\n")

def sh(cmd, **kw):
    log("RUN:", cmd[:200])
    r = subprocess.run(cmd, shell=True, capture_output=True, text=True, **kw)
    tail = (r.stdout or "")[-1500:] + (r.stderr or "")[-1500:]
    log("exit", r.returncode, tail.replace("\n", " | ")[-1200:])
    return r

try:
    os.chdir(BASE)
    log("start; disk free GB:", shutil.disk_usage("/tmp").free // 2**30)
    import torch
    log("torch", torch.__version__, "cuda", torch.cuda.is_available(),
        torch.cuda.get_device_name(0) if torch.cuda.is_available() else "-",
        "vram GB", round(torch.cuda.mem_get_info(0)[1]/2**30, 1) if torch.cuda.is_available() else "-")

    # ---- install DiffSynth ----
    if not os.path.exists(f"{BASE}/DiffSynth-Studio"):
        r = sh(f"cd {BASE} && git clone --depth 1 https://gh-proxy.com/https://github.com/modelscope/DiffSynth-Studio.git || git clone --depth 1 https://mirror.ghproxy.com/https://github.com/modelscope/DiffSynth-Studio.git || git clone --depth 1 https://github.com/modelscope/DiffSynth-Studio.git")
        if r.returncode != 0:
            sh(f"{PY} -m pip install -q diffsynth")
    sh(f"{PY} -m pip install -q ftfy modelscope imageio[ffmpeg] einops safetensors transformers accelerate peft")
    log("python:", PY)
    import importlib
    if f"{BASE}/DiffSynth-Studio" not in sys.path:
        sys.path.insert(0, f"{BASE}/DiffSynth-Studio")
    importlib.invalidate_caches()
    log("repo contents:", os.listdir(f"{BASE}/DiffSynth-Studio")[:12] if os.path.exists(f"{BASE}/DiffSynth-Studio") else "MISSING")
    try:
        import diffsynth
        log("diffsynth import ok")
    except Exception as e:
        log("diffsynth import failed, installing deps:", repr(e))
        sh(f"{PY} -m pip install -q --no-deps -e {BASE}/DiffSynth-Studio")
        import diffsynth
        log("diffsynth import ok after deps")

    # ---- inputs ----
    sh(f"cd {BASE} && wget -q -O ref_image_hd.jpg https://cdn.jsdelivr.net/gh/zz44-hub/muse-usage-data@main/mimicmotion/ref_image_hd.jpg && wget -q -O pose_video.mp4 https://cdn.jsdelivr.net/gh/zz44-hub/muse-usage-data@main/mimicmotion/pose_video.mp4 && ls -la ref_image_hd.jpg pose_video.mp4")
    # driving frames: resample to 24fps, first 81 frames, center-crop 9:16, resize 576x1024
    sh(f"cd {BASE} && ffmpeg -y -v error -i pose_video.mp4 -vf \"fps=24,crop='min(iw,ih*9/16)':'min(ih,iw*16/9)',scale=720:1280\" -frames:v 81 drive_%03d.png && ls drive_*.png | wc -l")
    sh(f"cd {BASE} && python3 -c \"from PIL import Image; im=Image.open('ref_image_hd.jpg').convert('RGB'); im.resize((720,1280)).save('ref_576.jpg'); print('ref saved', im.size)\"")

    # ---- load pipeline ----
    os.environ["MODELSCOPE_CACHE"] = os.path.join(BASE, "modelscope_cache")
    os.environ["HF_HOME"] = os.path.join(BASE, "hf_cache")
    from PIL import Image
    from diffsynth.utils.data import save_video, VideoData
    from diffsynth.pipelines.wan_video import WanVideoPipeline, ModelConfig
    from diffsynth.core.quant import QuantizeConfig

    vram_config = {
        "offload_dtype": torch.bfloat16,
        "offload_device": "cuda",
        "onload_dtype": torch.bfloat16,
        "onload_device": "cuda",
        "preparing_dtype": torch.bfloat16,
        "preparing_device": "cuda",
        "computation_dtype": torch.bfloat16,
        "computation_device": "cuda",
    }
    sh(f"cd {BASE} && wget -q -O Wan2.1_VAE.pth https://modelscope.cn/models/Wan-AI/Wan2.1-T2V-14B/resolve/master/Wan2.1_VAE.pth && ls -la Wan2.1_VAE.pth")
    log("loading pipeline (downloading weights, this is the long part)...")
    t0 = time.time()
    pipe = WanVideoPipeline.from_pretrained(
        torch_dtype=torch.bfloat16,
        device="cuda",
        model_configs=[
            ModelConfig(model_id="Wan-AI/Wan2.2-Animate-2-14B", origin_file_pattern="wan_animate_2/wan_animate_2_bf16_distillation.safetensors", **vram_config),
            ModelConfig(model_id="Wan-AI/Wan2.2-Animate-2-14B", origin_file_pattern="videomodel/Wan-AI/models_t5_umt5-xxl-enc-bf16.pth", **vram_config),
            ModelConfig(model_id="Wan-AI/Wan2.2-Animate-2-14B", origin_file_pattern="videomodel/Wan-AI/models_clip_open-clip-xlm-roberta-large-vit-huge-14.pth", **vram_config),
            ModelConfig(path=f"{BASE}/Wan2.1_VAE.pth", **vram_config),
        ],
        tokenizer_config=ModelConfig(model_id="Wan-AI/Wan2.2-Animate-2-14B", origin_file_pattern="videomodel/Wan-AI/umt5-xxl/"),
        vram_limit=torch.cuda.mem_get_info("cuda")[1] / (1024 ** 3) - 1,
    )
    log("pipeline loaded in", round(time.time()-t0), "s")

    reference_image = Image.open(f"{BASE}/ref_576.jpg").convert("RGB")
    import glob
    drive_files = sorted(glob.glob(f"{BASE}/drive_*.png"))
    log("driving frames:", len(drive_files))
    reference_video = [Image.open(f).convert("RGB") for f in drive_files]
    num_frames = len(reference_video)

    log("generating sample", num_frames, "frames 720x1280 ...")
    t0 = time.time()
    video = pipe(
        prompt="人物外观描述：一名年轻女性，棕色大波浪长发过肩，皮肤白皙，鹅蛋脸，穿浅蓝色短款上衣和深色高腰短裤。背景描述：背景为纯色浅灰色影棚，干净无杂物。",
        animate2_prompt_ref="视频中的人在跳舞，背景静止",
        animate2_reference_image=reference_image,
        animate2_reference_video=reference_video,
        animate2_log_scale=-1.3,
        num_frames=num_frames, height=1280, width=720,
        num_inference_steps=10, cfg_scale=1.0,
        seed=0, tiled=True,
    )
    log("generated in", round(time.time()-t0), "s; frames:", len(video))
    out = os.path.join(BASE, "sample_wan_animate2.mp4")
    save_video(video, out, fps=24, quality=5)
    log("SAMPLE DONE:", out, os.path.getsize(out))
except Exception:
    log("FAILED:\n" + traceback.format_exc())
