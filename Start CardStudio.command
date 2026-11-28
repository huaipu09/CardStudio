#!/bin/zsh
# Double-click this file in Finder to start CardStudio.
cd "$(dirname "$0")" || exit 1
exec python3 app.py
