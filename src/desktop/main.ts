// The desktop app (Electron): starts the server inside the app and shows the
// panel in a window. Built by `pnpm desktop:build`, packaged by `pnpm desktop:package`.
//
// Electron runs this file in its "main process", which is plain Node.js, so the
// server code runs unchanged. The window is a browser showing the same panel as
// http://localhost:<port>; it gets no Node access (contextIsolation, sandbox).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { app, BrowserWindow, dialog, Menu, shell } from "electron";
import { loadSettings } from "../server/settings.js";
import { type RunningServer, startServer } from "../server/start.js";
import {
  type DesktopPaths,
  desktopEnv,
  logFile,
  SETTINGS_TEMPLATE,
  settingsFile,
} from "./config.js";

let server: RunningServer | null = null;
let window: BrowserWindow | null = null;

function paths(): DesktopPaths {
  return {
    userData: app.getPath("userData"),
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
    isPackaged: app.isPackaged,
  };
}

/** Reads settings.env, creating it from the template on first start. */
function readSettingsFile(): string {
  const file = settingsFile(paths());
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, SETTINGS_TEMPLATE);
  }
  return readFileSync(file, "utf8");
}

function restart() {
  app.relaunch();
  app.quit();
}

function buildMenu() {
  const appMenu: Electron.MenuItemConstructorOptions = {
    label: app.name,
    submenu: [
      { role: "about" },
      { type: "separator" },
      { label: "Open Settings File", click: () => shell.openPath(settingsFile(paths())) },
      { label: "Open Data Folder", click: () => shell.openPath(paths().userData) },
      { label: "Open Server Log", click: () => shell.openPath(logFile(paths())) },
      { label: "Restart", click: restart },
      { type: "separator" },
      { role: "hide" },
      { role: "hideOthers" },
      { role: "unhide" },
      { type: "separator" },
      { role: "quit" },
    ],
  };
  // The standard Edit menu makes copy and paste work in the panel.
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      appMenu,
      { role: "editMenu" },
      { role: "viewMenu" },
      { role: "windowMenu" },
    ]),
  );
}

/** Only web links leave the app for the default browser; never file:, smb:, or app schemes. */
function isSafeExternal(target: string): boolean {
  try {
    const { protocol } = new URL(target);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

function openWindow(url: string) {
  window = new BrowserWindow({
    width: 1200,
    height: 860,
    title: "Meeting Highlighter",
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  const origin = new URL(url).origin;
  // Links to other sites (and "Open recap", which opens a new window) go to the
  // default browser; the window itself only ever shows the panel.
  window.webContents.setWindowOpenHandler(({ url: target }) => {
    if (isSafeExternal(target)) shell.openExternal(target);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, target) => {
    if (new URL(target).origin !== origin) {
      event.preventDefault();
      if (isSafeExternal(target)) shell.openExternal(target);
    }
  });
  // The panel needs no camera, microphone, location or notifications from the
  // window (capture runs in the helper), so every permission request is refused.
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  );
  window.on("closed", () => {
    window = null;
  });
  window.loadURL(url);
}

async function start() {
  buildMenu();
  const where = paths();
  let settings: ReturnType<typeof loadSettings>;
  try {
    settings = loadSettings(desktopEnv(where, readSettingsFile()));
    mkdirSync(dirname(logFile(where)), { recursive: true });
    server = await startServer(settings, {
      panelDir: join(where.appPath, "dist/panel"),
      migrationsFolder: join(where.appPath, "drizzle"),
      logFile: logFile(where),
    });
  } catch (error) {
    // Bad settings, or the port is taken (another copy of the server running).
    const message = error instanceof Error ? error.message : String(error);
    const choice = dialog.showMessageBoxSync({
      type: "error",
      message: "Meeting Highlighter couldn't start",
      detail: `${message}\n\nSettings file: ${settingsFile(where)}`,
      buttons: ["Open Settings File", "Quit"],
    });
    if (choice === 0) await shell.openPath(settingsFile(where));
    app.exit(1);
    return;
  }
  openWindow(server.url);
}

// One copy of the app at a time: a second start just shows the first window.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.whenReady().then(start);

  // Closing the window ends the app (and stops capture), on macOS too.
  app.on("window-all-closed", () => app.quit());

  // Stop capture and close the tunnel and database before quitting.
  let closing = false;
  app.on("before-quit", (event) => {
    if (!server || closing) return;
    closing = true;
    event.preventDefault();
    const running = server;
    server = null;
    running
      .close()
      .catch((error) => console.error("Shutdown failed:", error))
      .finally(() => app.quit());
  });
}
