---
packages: @parcha/agentrun-serve
kind: fix
---
Fal and Monid jobs keep `.fbx`, `.obj`, `.stl`, `.ply`, `.usdz`, `.gltf`, `.mtl` and `.bvh` outputs as downloads under `media/` so they stay available after the provider link expires.
