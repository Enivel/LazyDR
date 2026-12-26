#!/usr/bin/env bash
# 构建 VisualAnchor 回归测试 CLI 到 .build/va
set -euo pipefail
cd "$(dirname "$0")"
swift build -c release --product va
cp "$(swift build -c release --show-bin-path)/va" .build/va
echo "built: .build/va"
