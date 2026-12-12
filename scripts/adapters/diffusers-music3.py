"""Local MiniMax-Music3 entry point. --dry-run needs only the Python standard library."""
import argparse
import json
from pathlib import Path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--prompt", required=True)
    parser.add_argument("--lyrics", default="")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--vram-profile", choices=["auto", "full_24g", "cpu_offload_22g", "stream_8g"], default="auto")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    if args.dry_run:
        print(json.dumps({"dryRun": True, "model": args.model, "output": str(args.output), "profile": args.vram_profile}))
        return

    import soundfile
    import torch
    from diffusers import ModularPipeline

    profile = args.vram_profile
    if profile == "auto":
        free, _ = torch.cuda.mem_get_info()
        profile = "full_24g" if free >= 24 * 2**30 else "cpu_offload_22g" if free >= 22 * 2**30 else "stream_8g"
    pipeline = ModularPipeline.from_pretrained(args.model, torch_dtype=torch.bfloat16)
    pipeline.load_components(torch_dtype=torch.bfloat16)
    if profile == "full_24g":
        pipeline.to("cuda")
    elif profile == "cpu_offload_22g":
        pipeline.enable_model_cpu_offload()
    else:
        pipeline.enable_group_offload(onload_device=torch.device("cuda"), offload_device=torch.device("cpu"),
                                      offload_type="leaf_level", use_stream=True)
    result = pipeline(prompt=args.prompt, lyrics=args.lyrics)
    waveforms = result.audios
    waveform = waveforms[0]
    if hasattr(waveform, "detach"):
        waveform = waveform.detach().cpu().float().numpy()
    if waveform.ndim == 2 and waveform.shape[0] in (1, 2):
        waveform = waveform.T
    args.output.parent.mkdir(parents=True, exist_ok=True)
    soundfile.write(str(args.output), waveform, 32000)
    print(json.dumps({"output": str(args.output)}))


if __name__ == "__main__":
    main()

