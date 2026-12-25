# Cozinha 2 — Tour 360° 8K Editorial (Modo Dia)

Visualizador interativo 360° fotorrealista da **Cozinha 2** em modo Dia com giro contínuo de cabeça e nitidez 8K no zoom:

- **Cubemap 8K (`6 × 2048×2048` em `.webp`)** costurado com *blending* multibanda (pirâmide Laplaciana) a partir de **8 fatias verticais `3:4` de 4,1 MP (`1752×2336`)** geradas no app Gemini sobre bases nítidas do `cozinha2.blend`.
- **Carregamento progressivo (`512px → 2048px`)** para abertura instantânea seguida de upgrade automático para 8K com mipmaps trilineares e filtro anisotrópico.
- **Motor WebGL `samplerCube` nativo (~12 KB de JS)** sem dependências externas, verticais 100% retas (projeção retilínea) e giro suave com inércia física.

## Controles
- **Arrastar com mouse/dedo (ou giroscópio no celular):** girar a cabeça livremente 360°
- **Botões embaixo, setas `←` `→` ou teclas `1–5`:** girar automaticamente até cada vista pré-selecionada
- **Scroll / Pinça / Duplo clique:** zoom nítido 8K até 2,5× nos detalhes
- **`Espaço`:** ligar/pausar giro automático cinematográfico
- **`I`:** painel de diagnóstico (FPS, peso WebP, VRAM, RAM, ângulo/FOV)
- **`F`:** tela cheia
