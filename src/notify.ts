/**
 * Cross-platform desktop notifications with no extra dependencies.
 * Windows: native toast via PowerShell + WinRT. macOS: osascript. Linux: notify-send.
 */
import { spawnSync } from "node:child_process";

export function notify(title: string, body: string): boolean {
  try {
    if (process.platform === "win32") {
      const xml = `<toast><visual><binding template="ToastGeneric"><text>${esc(title)}</text><text>${esc(body)}</text></binding></visual></toast>`;
      const script = [
        "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
        "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
        "$x = New-Object Windows.Data.Xml.Dom.XmlDocument",
        // PowerShell also ends a '…' string at a curly single quote, so double those too.
        `$x.LoadXml('${xml.replace(/['\u2018-\u201b]/g, "$&$&")}')`,
        "$t = [Windows.UI.Notifications.ToastNotification]::new($x)",
        // Borrow PowerShell's registered AppUserModelID so the toast is allowed to show.
        "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show($t)",
      ].join("; ");
      return spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: "ignore" }).status === 0;
    }
    if (process.platform === "darwin") {
      const s = `display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)}`;
      return spawnSync("osascript", ["-e", s], { stdio: "ignore" }).status === 0;
    }
    return spawnSync("notify-send", [title, body], { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
