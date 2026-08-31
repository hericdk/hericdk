# PixelOLED Studio Web

Editor de bitmaps e animações **pixel a pixel** para displays OLED monocromáticos (SSD1306), feito 100% em **HTML5 + CSS + JavaScript puro** — sem build, sem dependências, sem backend. Basta abrir o `index.html` no navegador.

O código gerado é pronto para uso em **ESP32** (e Arduino em geral) com as bibliotecas `Adafruit_GFX` + `Adafruit_SSD1306`.

> Projeto inspirado no conceito do [PixelOLED Studio](https://github.com/Uriel-Engine/PixelOLED-Studio) (app desktop em Python/Tkinter), reimplementado do zero como aplicação web com edição, conversão de imagens e exportação totalmente funcionais.

## ✨ Funcionalidades

- **Editor híbrido raster + vetorial**: lápis, borracha e balde de tinta pintam pixels soltos; linha, retângulo, círculo e triângulo criam **elementos editáveis** (não pixels fixos) que continuam ajustáveis depois de desenhados.
- **Elementos editáveis**: com a ferramenta Seleção, clique numa forma para selecionar o **grupo inteiro** (arraste para mover tudo junto) ou dê um **duplo clique** para editar só aquele elemento — arrastar para mover, alça verde para **girar**, alças azuis para **redimensionar** (segure **Shift** para manter largura/altura iguais, tipo quadrado/círculo perfeito). Cada elemento tem espessura de linha, opção **preenchido ou só contorno**, e **raio de borda** (cantos arredondados) para retângulos.
- **Grupos**: toda forma criada entra no grupo ativo; use "+ Novo grupo" para começar a agrupar outras formas separadamente. Grupos podem ser renomeados (duplo clique no nome) ou excluídos.
- **Texto** como elemento vetorial (mover/girar/redimensionar como qualquer forma), renderizado a partir de qualquer fonte do sistema (inclusive acentos) e convertido para 1-bit.
- **Resoluções**: presets 128×64 e 128×32 (padrão SSD1306), ou resolução customizada.
- **Animação por quadros**: barra inferior com miniaturas dos quadros (pode ser **minimizada** para ganhar espaço de tela), quantidade ilimitada de quadros, duração individual configurável (ms), reordenar, duplicar, excluir e pré-visualização com play/pause. **Onion skin**: ao criar um quadro novo, o quadro anterior aparece automaticamente em transparência numa cor diferente (âmbar) sobre o quadro atual (branco), para facilitar animar quadro a quadro vendo o antes/depois.
- **Conversão real de imagens**: importe PNG/JPG/etc., com modos de ajuste (conter/cobrir/esticar), *dithering* Floyd–Steinberg, limiar (threshold) ajustável e inversão — cada imagem pode virar o quadro atual ou um novo quadro (inclusive importando várias imagens em lote para montar uma animação).
- **Importação de código C existente**: cole um array de bytes (`0x..`) já usado em outro projeto e ele é decodificado de volta para pixels editáveis.
- **Exportação para ESP32/Arduino**:
  - **Sketch `.ino` completo**, pronto para compilar: inclui `Wire`, `Adafruit_GFX`, `Adafruit_SSD1306`, os arrays de bitmap, `setup()`/`loop()` já prontos (imagem estática ou ciclando os quadros da animação nas durações definidas).
  - **Cabeçalho `.h`** só com os arrays de bitmap (`PROGMEM`), para incluir em um sketch já existente.
  - **XBM** (`.xbm`) do quadro atual.
  - **PNG** do quadro atual ou de todos os quadros lado a lado (spritesheet), em qualquer escala.
  - **Projeto `.json`** (salvar/abrir) para continuar editando depois.
- Empacotamento de bits em dois formatos, conforme a biblioteca usada no seu projeto:
  - **Horizontal** — formato usado por `Adafruit_GFX::drawBitmap()` (padrão, recomendado).
  - **Vertical (páginas nativas SSD1306)** — para quem escreve direto no buffer do display (U8g2, drivers próprios).
- Desfazer/refazer, grade de pixels, zoom e atalhos de teclado.
- **Tudo roda no navegador**: nenhuma imagem, desenho ou código é enviado para qualquer servidor.

## 🚀 Como usar

Não precisa de instalação. Duas opções:

1. Abra `pixel-oled-studio/index.html` diretamente no navegador, ou
2. Sirva a pasta com qualquer servidor estático (opcional, útil para evitar restrições de `file://` em alguns navegadores):
   ```bash
   cd pixel-oled-studio
   python3 -m http.server 8080
   # depois acesse http://localhost:8080
   ```

## 🎨 Fluxo básico

1. Escolha a resolução do seu display (128×64 ou 128×32) no painel **Tela**.
2. Desenhe com as ferramentas da barra lateral (lápis/borracha/balde para pixels soltos, ou linha/retângulo/círculo/triângulo/texto para elementos editáveis), ou clique em **Importar imagem** para converter uma foto/logo em bitmap.
3. Use a ferramenta **Seleção** para reposicionar formas: clique para selecionar o grupo (mover tudo junto) ou duplo clique para editar só um elemento (mover/girar/redimensionar/raio de borda). Ajuste espessura, preenchido e raio de borda no painel esquerdo — eles editam o elemento selecionado ao vivo.
4. Para animações, use a barra **Quadros** no rodapé (pode minimizar com o botão ▾): adicione/duplique quadros e defina a duração de cada um. O quadro anterior aparece em âmbar semitransparente (onion skin) para guiar a animação. Use **Reproduzir** para conferir o resultado.
5. Clique em **Exportar código…**, escolha o formato (sketch `.ino` completo é o mais rápido para testar), ajuste nome da variável, endereço I²C e pinos SDA/SCL do seu ESP32, e baixe o arquivo.
6. Abra o `.ino` na Arduino IDE, instale as bibliotecas **Adafruit GFX** e **Adafruit SSD1306** pelo Gerenciador de Bibliotecas, selecione sua placa ESP32 e faça o upload.

## 🔌 Ligação do display (ESP32 + SSD1306 I²C)

| Display | ESP32 (padrão) |
|---|---|
| VCC | 3V3 |
| GND | GND |
| SDA | GPIO 21 |
| SCL | GPIO 22 |

Endereço I²C mais comum: `0x3C` (alguns módulos usam `0x3D`). Os pinos SDA/SCL e o endereço são configuráveis na tela de exportação.

## 📦 Formato dos bitmaps

- **Horizontal (Adafruit_GFX)**: cada linha ocupa `ceil(largura/8)` bytes; o bit mais significativo (MSB) de cada byte corresponde ao pixel mais à esquerda daquele byte. É o formato esperado por `display.drawBitmap(x, y, bitmap, w, h, cor)`.
- **Vertical (páginas SSD1306)**: a tela é dividida em páginas de 8 linhas; cada byte representa uma coluna de 8 pixels, com o bit menos significativo (LSB) no topo. Útil para quem escreve diretamente no buffer do controlador (ex.: U8g2 em modo full buffer).

## 🗂️ Estrutura do projeto

```
pixel-oled-studio/
├── index.html   # estrutura da interface
├── style.css    # tema visual (dark, estilo "editor pixel")
├── app.js       # toda a lógica: desenho, animação, conversão de imagem e exportação
└── README.md
```

## 🛠️ Tecnologia

Apenas HTML5, CSS3 e JavaScript (ES6+) nativos — sem frameworks, sem etapa de build, sem dependências externas. Uso extensivo de `<canvas>` para edição e renderização, `FileReader`/`Blob`/`URL.createObjectURL` para importar e exportar arquivos localmente.

## Licença

MIT.
