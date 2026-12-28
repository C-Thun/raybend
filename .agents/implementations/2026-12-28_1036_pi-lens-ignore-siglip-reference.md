# 2026-12-28T10:36+08:00 — pi-lens 忽略一次性实验脚本 prepare_siglip_reference.py

`.pi-lens.json` 新增项目级 `ignore`：`scripts/ai/prepare_siglip_reference.py`。

原因：该脚本的 `import torch` / `import transformers` 是 Pyright 在项目 Python 环境里的真实缺包诊断（不是误报），但按 `docs/ai/2026-10-04/README.md` 它本来就跑在独立实验 Python 环境；它不在发版镜像输入、不在 `cargo package`、不被任何构建/发版脚本引用，不影响打包。加忽略只是让 pi-lens 面板不再把这两条当阻塞错误，其它文件检查不受影响。

验证：`.pi-lens.json` JSON 解析通过；改后 `lens_diagnostics` 的 workspace 扫描不再报该文件。
