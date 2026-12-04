#!/usr/bin/env bash
# Build the floating widget and the alert overlay (macOS, needs Xcode command line tools: xcode-select --install).
set -euo pipefail
cd "$(dirname "$0")/.."
command -v swiftc >/dev/null || { echo "swiftc not found: run xcode-select --install"; exit 1; }
swiftc -O widget/widget.swift -o widget/widget
swiftc -O alarm/alarm.swift -o alarm/alarm
echo "built widget/widget and alarm/alarm"
