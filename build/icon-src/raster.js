// usage: electron raster.js <in.svg> <out.png> <size> [...more triples]. Renders SVG with Chromium, transparent background.
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});   // keep going between files
app.whenReady().then(async () => {
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i += 3) {
    const [src, out, size] = [a[i], a[i + 1], +a[i + 2]];
    const svg = fs.readFileSync(src, 'utf8');
    const win = new BrowserWindow({ show: false, width: size, height: size, transparent: true, frame: false, backgroundColor: '#00000000', webPreferences: { offscreen: true } });
    const html = `<!doctype html><html><body style="margin:0;background:transparent;overflow:hidden">${svg.replace('<svg ', `<svg width="${size}" height="${size}" `)}</body></html>`;
    await win.loadURL('data:text/html;base64,' + Buffer.from(html).toString('base64'));
    await new Promise((r) => setTimeout(r, 400));
    const img = await win.webContents.capturePage({ x: 0, y: 0, width: size, height: size });
    fs.writeFileSync(out, img.resize({ width: size, height: size }).toPNG());
    win.destroy();
  }
  app.quit();
});
