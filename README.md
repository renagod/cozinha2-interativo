# Cozinha 2 — Tour Interativo Editorial (Modo Dia)

Visualizador interativo fotorrealista da **Cozinha 2** em modo Dia, construído com:

- **5 vistas capa de revista** em `.webp` (1920×1080) com iluminação e acabamento editorial coerentes.
- **Mapas de profundidade (*depth maps*) reais** extraídos direto do `cozinha2.blend` no Blender 5.3.1.
- **Motor WebGL nativo sem dependências externas (~12 KB de JS)** com *Parallax Occlusion Mapping* (POM 8 passos + refinamento binário), transições cinematográficas (*depth-warp + crossfade*) e gerenciamento de VRAM (apenas a vista ativa fica na GPU).

## Controles
- **Mouse / Arraste / Giroscópio:** paralaxe 3D suave
- **Scroll / Duplo clique:** zoom para inspecionar detalhes
- **Teclas `1–5` ou `←` `→`:** alternar entre as 5 vistas
- **`I`:** painel de diagnóstico (FPS, peso dos assets, VRAM e RAM)
- **`F`:** tela cheia
