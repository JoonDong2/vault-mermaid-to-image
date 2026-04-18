const { Plugin, Notice, PluginSettingTab, Setting } = require("obsidian");
const { execFile, execSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const DEFAULT_SETTINGS = {
  imageFolder: "images",
};

// Mermaid config per diagram type
const MERMAID_CONFIGS = {
  default: {
    theme: "default",
    flowchart: { curve: "basis", useMaxWidth: false },
  },
  sequence: {
    theme: "default",
    // useMaxWidth:false + wrap:false → render at natural width so message
    // labels don't get aggressively wrapped. Fixes the narrow-output issue.
    sequence: {
      useMaxWidth: false,
      wrap: false,
      actorMargin: 80,
      messageMargin: 40,
      boxMargin: 10,
    },
  },
  state: {
    theme: "default",
    stateDiagram: { useMaxWidth: false },
  },
};

const RENDER_WIDTHS = {
  default: 2400,
  sequence: 1600,
  state: 1200,
};

function detectDiagramType(code) {
  const firstLine = code.trim().split("\n")[0].trim();
  if (firstLine.startsWith("sequenceDiagram")) return "sequence";
  if (firstLine.startsWith("stateDiagram")) return "state";
  return "default";
}

function imageLinksRe(baseName) {
  const escaped = baseName.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
  return new RegExp(
    `\\n?!\\[\\[mermaid-${escaped}-[^\\]]*\\.(svg|png)\\]\\]`,
    "g"
  );
}

// Locate npx binary
function findNpxPath() {
  // 1) `which npx` from a login shell
  try {
    const result = execSync('/bin/zsh -lc "which npx"', {
      encoding: "utf8",
      timeout: 10000,
    }).trim();
    if (result && fs.existsSync(result)) return result;
  } catch (_) {}

  // 2) Scan nvm directories
  const nvmDir = path.join(os.homedir(), ".nvm/versions/node");
  if (fs.existsSync(nvmDir)) {
    const versions = fs.readdirSync(nvmDir).sort().reverse();
    for (const ver of versions) {
      const npx = path.join(nvmDir, ver, "bin/npx");
      if (fs.existsSync(npx)) return npx;
    }
  }

  // 3) Common install locations
  for (const p of ["/opt/homebrew/bin/npx", "/usr/local/bin/npx"]) {
    if (fs.existsSync(p)) return p;
  }

  return null;
}

class MermaidToImagePlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    // Resolve npx path once on load
    this._npxPath = findNpxPath();
    if (this._npxPath) {
      this._npxDir = path.dirname(this._npxPath);
      console.log(`[mermaid-to-image] npx: ${this._npxPath}`);
    } else {
      console.warn("[mermaid-to-image] npx not found");
    }

    this.addCommand({
      id: "convert-mermaid-current-file",
      name: "Convert Mermaid blocks to images (current file)",
      callback: () => this.convertCurrentFile(),
    });

    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (file.extension === "md") {
          menu.addItem((item) => {
            item
              .setTitle("Convert Mermaid → Image")
              .setIcon("image")
              .onClick(() => this.convertFile(file));
          });
        }
      })
    );

    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu) => {
        menu.addItem((item) => {
          item
            .setTitle("Convert Mermaid → Image")
            .setIcon("image")
            .onClick(() => this.convertCurrentFile());
        });
      })
    );

    this.addSettingTab(new MermaidToImageSettingTab(this.app, this));
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  async convertCurrentFile() {
    const file = this.app.workspace.getActiveFile();
    if (!file || file.extension !== "md") {
      new Notice("Please open a markdown file.");
      return;
    }
    await this.convertFile(file);
  }

  async convertFile(file) {
    if (!this._npxPath) {
      new Notice("❌ npx not found. Please check that Node.js is installed.");
      return;
    }

    const notice = new Notice(`🔄 Converting Mermaid: ${file.basename}`, 0);

    try {
      const baseName = file.basename;
      let content = await this.app.vault.read(file);

      // --- Step 0: Clean up previous output ---
      const oldImageNames = [];
      const globalSearchRe = new RegExp(
        `mermaid-${baseName.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&")}-[^\\]]*\\.(svg|png)`,
        "g"
      );
      let m;
      while ((m = globalSearchRe.exec(content)) !== null) {
        oldImageNames.push(m[0]);
      }

      let deletedCount = 0;
      for (const imgName of oldImageNames) {
        const imgPath = `${this.settings.imageFolder}/${imgName}`;
        const imgFile = this.app.vault.getAbstractFileByPath(imgPath);
        if (imgFile) {
          await this.app.vault.delete(imgFile);
          deletedCount++;
        }
      }

      const linkRe = imageLinksRe(baseName);
      content = content.replace(linkRe, "");
      content = content.replace(/^```\$mermaid$/gm, "```mermaid");
      content = content.replace(/\n{3,}/g, "\n\n");

      if (deletedCount > 0) {
        notice.setMessage(`🗑️ Deleted ${deletedCount} existing image(s)`);
      }

      // --- Step 1: Extract mermaid blocks ---
      const blocks = [];
      const blockRe = /^```mermaid\s*\n([\s\S]*?)^```\s*$/gm;
      let match;
      while ((match = blockRe.exec(content)) !== null) {
        blocks.push({
          fullMatch: match[0],
          code: match[1],
          index: match.index,
        });
      }

      if (blocks.length === 0) {
        notice.setMessage("⚠️ No mermaid blocks found.");
        setTimeout(() => notice.hide(), 3000);
        await this.app.vault.modify(file, content);
        return;
      }

      notice.setMessage(
        `🔍 Found ${blocks.length} mermaid block(s), converting...`
      );

      // Ensure image folder exists
      const imgFolder = this.settings.imageFolder;
      if (!this.app.vault.getAbstractFileByPath(imgFolder)) {
        await this.app.vault.createFolder(imgFolder);
      }

      // --- Step 2: Prepare tmp dir, convert to PNG via mmdc ---
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mermaid-"));
      const puppeteerFile = path.join(tmpDir, "puppeteer.json");
      fs.writeFileSync(
        puppeteerFile,
        JSON.stringify({
          headless: true,
          args: ["--no-sandbox", "--disable-setuid-sandbox"],
        })
      );

      let generated = 0;
      let failed = 0;
      let lastError = "";

      try {
        // Process in reverse so earlier block indices aren't shifted by replacements
        for (let i = blocks.length - 1; i >= 0; i--) {
          const block = blocks[i];
          const blockNum = i + 1;
          const diagramType = detectDiagramType(block.code);

          try {
            notice.setMessage(
              `🔄 Converting block ${blockNum}/${blocks.length}...`
            );

            const pngData = await this.renderToImage(
              tmpDir,
              puppeteerFile,
              block.code.trim(),
              diagramType,
              blockNum
            );

            const timestamp = this.getTimestamp();
            const imageName = `mermaid-${baseName}-${blockNum}-${timestamp}.png`;
            const imagePath = `${imgFolder}/${imageName}`;

            await this.app.vault.createBinary(imagePath, pngData);

            const replacement =
              block.fullMatch.replace(/^```mermaid/m, "```$mermaid") +
              `\n\n![[${imageName}]]`;

            content =
              content.slice(0, block.index) +
              replacement +
              content.slice(block.index + block.fullMatch.length);

            generated++;
          } catch (err) {
            console.error(`[mermaid-to-image] Block #${blockNum} failed:`, err);
            lastError = err.message;
            failed++;
          }
        }
      } finally {
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch (_) {}
      }

      await this.app.vault.modify(file, content);

      if (generated > 0) {
        const msg = `✅ Generated ${generated}${failed > 0 ? `, ❌ ${failed} failed` : ""}`;
        notice.setMessage(msg);
      } else {
        notice.setMessage(`❌ All failed: ${lastError}`);
      }
      setTimeout(() => notice.hide(), 5000);
    } catch (err) {
      console.error("[mermaid-to-image] Error:", err);
      notice.setMessage(`❌ Error: ${err.message}`);
      setTimeout(() => notice.hide(), 5000);
    }
  }

  renderToImage(tmpDir, puppeteerFile, code, diagramType, blockNum) {
    const inputFile = path.join(tmpDir, `block-${blockNum}.mmd`);
    const outputFile = path.join(tmpDir, `block-${blockNum}.png`);
    const configFile = path.join(tmpDir, `config-${blockNum}.json`);

    fs.writeFileSync(inputFile, code);
    const config = MERMAID_CONFIGS[diagramType] || MERMAID_CONFIGS.default;
    fs.writeFileSync(configFile, JSON.stringify(config));

    const width = RENDER_WIDTHS[diagramType] || RENDER_WIDTHS.default;

    const args = [
      "--yes",
      "@mermaid-js/mermaid-cli",
      "-i", inputFile,
      "-o", outputFile,
      "-w", String(width),
      "-s", "2",
      "-c", configFile,
      "-p", puppeteerFile,
    ];

    return new Promise((resolve, reject) => {
      execFile(
        this._npxPath,
        args,
        {
          timeout: 60000,
          env: {
            ...process.env,
            HOME: os.homedir(),
            PATH: [this._npxDir, "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
          },
        },
        (err, stdout, stderr) => {
          if (err) {
            return reject(new Error(stderr || err.message));
          }

          // mmdc writes either output.png or output-1.png
          let pngPath = outputFile;
          if (!fs.existsSync(pngPath)) {
            const altPath = outputFile.replace(".png", "-1.png");
            if (fs.existsSync(altPath)) {
              pngPath = altPath;
            } else {
              return reject(new Error("Failed to generate PNG"));
            }
          }

          try {
            const buffer = fs.readFileSync(pngPath);
            resolve(
              buffer.buffer.slice(
                buffer.byteOffset,
                buffer.byteOffset + buffer.byteLength
              )
            );
          } catch (e) {
            reject(e);
          }
        }
      );
    });
  }

  getTimestamp() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return (
      d.getFullYear() +
      pad(d.getMonth() + 1) +
      pad(d.getDate()) +
      "-" +
      pad(d.getHours()) +
      pad(d.getMinutes()) +
      pad(d.getSeconds())
    );
  }
}

class MermaidToImageSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "Mermaid to Image Settings" });

    new Setting(containerEl)
      .setName("Image folder")
      .setDesc("Folder path where PNG images will be saved (relative to vault root)")
      .addText((text) =>
        text
          .setPlaceholder("images")
          .setValue(this.plugin.settings.imageFolder)
          .onChange(async (value) => {
            this.plugin.settings.imageFolder = value || "images";
            await this.plugin.saveSettings();
          })
      );

    // Show resolved npx path
    containerEl.createEl("h3", { text: "Diagnostics" });
    const npxPath = this.plugin._npxPath || "Not found";
    new Setting(containerEl)
      .setName("npx path")
      .setDesc(npxPath);
  }
}

module.exports = MermaidToImagePlugin;
