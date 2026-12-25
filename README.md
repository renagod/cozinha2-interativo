# Cozinha 2 — Tour 360° Editorial (Modo Dia)

Visualizador interativo 360° fotorrealista da **Cozinha 2** em modo Dia com giro contínuo de cabeça:

- **Panorama 360° 4K (`4096×2048`)** em 1 único `.webp` de **223 KB** (com prévia progressiva 2K de 60 KB para abertura instantânea), costurado com *blending* multibanda (pirâmide Laplaciana) a partir de 5 painéis capa de revista alinhados à base Cycles do `cozinha2.blend`.
- **Motor WebGL nativo sem dependências externas (~31 KB totais de código)** com projeção retilínea (verticais 100% retas, zero olho de peixe), inércia física ao arrastar e transição contínua girando a câmera entre as 5 vistas pré-selecionadas.

## Controles
- **Arrastar com mouse/dedo (ou giroscópio no celular):** girar a cabeça livremente 360°
- **Botões embaixo, setas `←` `→` ou teclas `1–5`:** girar automaticamente até cada vista pré-selecionada
- **Scroll / Pinça / Duplo clique:** zoom suave nos detalhes
- **`Espaço`:** ligar/pausar giro automático cinematográfico
- **`I`:** painel de diagnóstico (FPS, peso WebP, VRAM, RAM, ângulo/FOV)
- **`F`:** tela cheia
