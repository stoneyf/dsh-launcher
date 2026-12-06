#!/usr/bin/env python
"""探测 gguf 模型文件，输出 JSON：
{architecture, native_context, kv_per_token, max_output, block_count,
 total_bytes, moe_bytes, pinned_bytes}。

- native_context: 模型原生上下文长度（arch.context_length），缺省为 null。
- kv_per_token:   每个 token 的 KV 缓存字节数（f16），只算全注意力层。
                  用于按显存反推可容纳的上下文长度。
- max_output:     模型本身能生成的最大输出 token（"模型上限"）。gguf 里通常没有
                  这个字段，按架构名 + 文件名做映射（见 MAX_OUTPUT_RULES），
                  匹配不到用 DEFAULT_MAX_OUTPUT。用于"自动"模式下算最大输出。
- block_count:    层数（arch.block_count）。
- total_bytes:    模型**全部分片**的权重总字节数。分片模型（如 -00001-of-00002）
                  里单个文件只有一部分，按文件名前缀把同目录的分片一起算——否则
                  显存估算会少算一半以上（2026-12-05 Qwen4 实测：只算首个分片
                  25.15GiB，实际 39.47GiB）。
- moe_bytes:      专家权重（张量名带 `_exps`，llama.cpp 的 MoE 命名约定）字节数，
                  用于配合 -cmoe / -ncmoe 折算有多少权重被留在内存。
- pinned_bytes:   llama.cpp 恒定留在内存、不进显存的大张量字节数（目前是
                  `per_layer_token_embd` 这类 per-layer 嵌入表，Qwen4 有 14.31GiB）。
依赖 gguf-py（pip install gguf）；缺失或解析失败时输出全 null（max_output 除外），
调用方走兜底。
用法: python probe_model.py <model.gguf>
"""
import os
import re
import sys
import json


def _norm(s) -> str:
    """去掉非字母数字、转小写，方便跨命名匹配（llama-3.1 → llama31）。"""
    return re.sub(r"[^a-z0-9]", "", str(s).lower())


# 架构/文件名 → 模型最大输出 token。按子串匹配，从上到下优先（更具体的在前）。
# 值是"模型能生成的上限"，不是上下文长度。匹配不到用 DEFAULT_MAX_OUTPUT。
MAX_OUTPUT_RULES = [
    ("qwen3", 65536),      # Qwen3 / Qwen3.5 / Qwen3.8 → 64K（官网 Max Output Length=65536）
    ("qwen2.5", 8192),     # Qwen2.5 → 8K
    ("qwen2", 8192),       # Qwen2 → 8K
    ("llama3.1", 8192),    # Llama 3.1 → 8K
    ("llama3", 4096),      # Llama 3 → 4K
    ("llama2", 4096),      # Llama 2 → 4K
    ("llama", 4096),       # Llama（其他版本）→ 4K
    ("mistral", 8192),     # Mistral → 8K
    ("gemma2", 8192),      # Gemma 2 → 8K
    ("gemma", 8192),       # Gemma → 8K
    ("phi4", 16384),       # Phi-4 → 16K
    ("phi3", 8192),        # Phi-3 → 8K
    ("deepseek", 8192),    # DeepSeek → 8K
]
DEFAULT_MAX_OUTPUT = 32768


def _max_output(arch, path) -> int:
    key = _norm(arch or "") + _norm(os.path.basename(path or ""))
    for pattern, val in MAX_OUTPUT_RULES:
        if _norm(pattern) in key:
            return val
    return DEFAULT_MAX_OUTPUT


_SPLIT_RE = re.compile(r"^(?P<stem>.+)-(?P<idx>\d{5})-of-(?P<total>\d{5})\.gguf$", re.I)


def split_files(model):
    """返回同一模型的全部分片路径（含自己）。不是分片就只返回自己。"""
    base = os.path.basename(model)
    m = _SPLIT_RE.match(base)
    if not m:
        return [model]
    folder = os.path.dirname(os.path.abspath(model))
    stem = m.group("stem").lower()
    total = m.group("total")
    parts = []
    try:
        for name in os.listdir(folder):
            mm = _SPLIT_RE.match(name)
            if mm is None:
                continue
            if mm.group("stem").lower() == stem and mm.group("total") == total:
                parts.append(os.path.join(folder, name))
    except OSError:
        return [model]
    parts.sort()
    return parts if parts else [model]


def _tensor_bytes(t) -> int:
    """张量占用的字节数（按量化块大小折算）。"""
    try:
        import gguf
        blck, size = gguf.GGML_QUANT_SIZES[t.tensor_type]
        return (int(t.n_elements) // int(blck)) * int(size)
    except Exception:
        return 0


def main() -> None:
    out = {"architecture": None, "native_context": None, "kv_per_token": None,
           "max_output": DEFAULT_MAX_OUTPUT, "block_count": None,
           "total_bytes": None, "moe_bytes": None, "pinned_bytes": None}
    if len(sys.argv) < 2:
        print(json.dumps(out))
        return
    model = sys.argv[1]
    try:
        import gguf
    except Exception:
        out["max_output"] = _max_output(None, model)
        print(json.dumps(out))
        return

    paths = split_files(model)
    total_bytes = 0
    moe_bytes = 0
    pinned_bytes = 0
    arch = None
    block_count = None
    readers = []
    try:
        for p in paths:
            readers.append((p, gguf.GGUFReader(p)))
    except Exception:
        out["max_output"] = _max_output(None, model)
        print(json.dumps(out))
        return

    for _p, g in readers:
        if arch is None:
            for k in g.fields:
                if k.endswith(".architecture"):
                    try:
                        arch = g.fields[k].contents()
                    except Exception:
                        arch = None
                    break
        if block_count is None and arch:
            try:
                block_count = g.fields[f"{arch}.block_count"].contents()
            except Exception:
                block_count = None
        for t in g.tensors:
            b = _tensor_bytes(t)
            total_bytes += b
            name = str(getattr(t, "name", "")).lower()
            if "_exps" in name:
                moe_bytes += b
            if "per_layer_token_embd" in name:
                pinned_bytes += b

    out["architecture"] = arch
    out["max_output"] = _max_output(arch, model)
    out["block_count"] = block_count
    out["total_bytes"] = total_bytes or None
    out["moe_bytes"] = moe_bytes or None
    out["pinned_bytes"] = pinned_bytes or None
    if arch:
        try:
            g = readers[0][1]
            get = lambda key: g.fields[key].contents() if key in g.fields else None
            out["native_context"] = get(f"{arch}.context_length")
            interval = get(f"{arch}.full_attention_interval") or 1
            kv_heads = get(f"{arch}.attention.head_count_kv")
            key_len = get(f"{arch}.attention.key_length")
            if block_count and kv_heads and key_len:
                # 全注意力层数（向上取整，略保守 → 少分配上下文更稳）
                n_full = -(-block_count // interval)
                # K+V、f16(2 字节)
                out["kv_per_token"] = n_full * 2 * kv_heads * key_len * 2
        except Exception:
            pass
    print(json.dumps(out))


if __name__ == "__main__":
    main()
