import { describe, expect, it } from "vitest";
import { loadSettings } from "../server/settings.js";
import { DESKTOP_PORT, desktopEnv, SETTINGS_TEMPLATE } from "./config.js";

const packaged = {
  userData: "/Users/me/Library/Application Support/Meeting Highlighter",
  appPath: "/Applications/Meeting Highlighter.app/Contents/Resources/app.asar",
  resourcesPath: "/Applications/Meeting Highlighter.app/Contents/Resources",
  isPackaged: true,
};

describe("desktopEnv", () => {
  it("keeps data in the app's folder and uses the bundled capture helper", () => {
    const env = desktopEnv(packaged, "", () => false);
    expect(env.DATABASE_PATH).toBe(`${packaged.userData}/data/meeting-highlighter.sqlite`);
    expect(env.RECORDINGS_DIR).toBe(`${packaged.userData}/recordings`);
    expect(env.MAC_CAPTURE_BIN).toBe(`${packaged.resourcesPath}/mh-capture`);
    expect(env.PORT).toBe(String(DESKTOP_PORT));
    expect(env.NODE_ENV).toBe("production");
    expect(env.NGROK_BIN).toBe("ngrok");
  });

  it("uses the repo's helper in development and finds Homebrew's ngrok", () => {
    const env = desktopEnv(
      { ...packaged, appPath: "/code/mh", isPackaged: false },
      "",
      (path) => path === "/opt/homebrew/bin/ngrok",
    );
    expect(env.MAC_CAPTURE_BIN).toBe("/code/mh/capture/mac/.build/release/mh-capture");
    expect(env.NGROK_BIN).toBe("/opt/homebrew/bin/ngrok");
  });

  it("lets settings.env override the defaults", () => {
    const env = desktopEnv(packaged, "PORT=4000\nAI_PROVIDER=fake\n# a comment\n", () => false);
    expect(env.PORT).toBe("4000");
    expect(env.AI_PROVIDER).toBe("fake");
  });

  it("starts with valid settings from the first-start template", () => {
    const settings = loadSettings(desktopEnv(packaged, SETTINGS_TEMPLATE, () => false));
    expect(settings.AI_PROVIDER).toBe("fake");
    expect(settings.PORT).toBe(DESKTOP_PORT);
  });
});
