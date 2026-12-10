using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text;
using Microsoft.Win32;

namespace PiDesktopSetup
{
    internal static class WindowsShell
    {
        private const string UninstallRegKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\PiDesktop";

        public static string PickDefaultInstallDir()
        {
            // Reuse existing installation path on upgrade so users don't have to re-select it.
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(UninstallRegKey))
                {
                    string existing = key != null ? key.GetValue("InstallLocation") as string : null;
                    if (!string.IsNullOrWhiteSpace(existing) && Directory.Exists(existing))
                    {
                        return existing.Trim();
                    }
                }
            }
            catch
            {
                // Ignore registry read failures
            }

            try
            {
                // Prefer the first ready non-C fixed drive with ample space to avoid filling C:,
                // falling back to %LocalAppData%\PiDesktop on single-drive machines.
                var drives = DriveInfo.GetDrives();
                foreach (var d in drives)
                {
                    if (d.DriveType == DriveType.Fixed && d.IsReady &&
                        !d.Name.StartsWith("C:", StringComparison.OrdinalIgnoreCase) &&
                        d.AvailableFreeSpace > 1024L * 1024 * 1024)
                    {
                        return Path.Combine(d.Name, "PiDesktop");
                    }
                }
            }
            catch
            {
                // Fallback below
            }
            string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            return Path.Combine(string.IsNullOrEmpty(local) ? @"C:\Programs" : local, "PiDesktop");
        }

        public static string BrowseForFolder(string initialDir)
        {
            var dlg = new OpenFileDialog
            {
                Title = "选择 Pi Desktop 安装目录",
                CheckFileExists = false,
                CheckPathExists = true,
                ValidateNames = false,
                ReadOnlyChecked = true,
                FileName = "选择此文件夹"
            };
            if (!string.IsNullOrWhiteSpace(initialDir))
            {
                string probe = initialDir;
                while (!string.IsNullOrEmpty(probe) && !Directory.Exists(probe))
                    probe = Path.GetDirectoryName(probe);
                if (!string.IsNullOrEmpty(probe) && Directory.Exists(probe))
                    dlg.InitialDirectory = probe;
            }
            if (dlg.ShowDialog() == true)
            {
                string chosen = Path.GetDirectoryName(dlg.FileName);
                if (!string.IsNullOrEmpty(chosen))
                    return chosen;
            }
            return null;
        }

        public static bool TryGetFreeBytes(string path, out long freeBytes)
        {
            freeBytes = 0;
            try
            {
                string root = Path.GetPathRoot(Path.GetFullPath(path));
                if (string.IsNullOrEmpty(root)) return false;
                var info = new DriveInfo(root);
                if (!info.IsReady) return false;
                freeBytes = info.AvailableFreeSpace;
                return true;
            }
            catch
            {
                return false;
            }
        }

        public static string FormatBytes(long bytes)
        {
            double val = bytes;
            string[] units = { "B", "KB", "MB", "GB", "TB" };
            int idx = 0;
            while (val >= 1024.0 && idx < units.Length - 1)
            {
                val /= 1024.0;
                idx++;
            }
            return string.Format("{0:0.#} {1}", val, units[idx]);
        }

        public static void CreateShortcut(string shortcutPath, string targetPath, string workingDir, string iconPath, string description)
        {
            string parent = Path.GetDirectoryName(shortcutPath);
            if (!string.IsNullOrEmpty(parent))
                Directory.CreateDirectory(parent);

            Type shellType = Type.GetTypeFromProgID("WScript.Shell");
            if (shellType == null) return;

            object shell = Activator.CreateInstance(shellType);
            try
            {
                object link = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { shortcutPath });
                Type linkType = link.GetType();
                linkType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, link, new object[] { targetPath });
                linkType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, link, new object[] { workingDir });
                linkType.InvokeMember("Description", BindingFlags.SetProperty, null, link, new object[] { description });
                if (!string.IsNullOrEmpty(iconPath) && File.Exists(iconPath))
                    linkType.InvokeMember("IconLocation", BindingFlags.SetProperty, null, link, new object[] { iconPath + ",0" });
                linkType.InvokeMember("Save", BindingFlags.InvokeMethod, null, link, null);
            }
            finally
            {
                if (shell != null)
                    System.Runtime.InteropServices.Marshal.FinalReleaseComObject(shell);
            }
        }

        public static string DesktopShortcutPath()
        {
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "Pi Desktop.lnk");
        }

        public static string StartMenuFolderPath()
        {
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Pi Desktop");
        }

        public static void RegisterAddRemovePrograms(string installDir, string appVersion, string uninstallExe, string iconPath)
        {
            try
            {
                using (var key = Registry.CurrentUser.CreateSubKey(UninstallRegKey))
                {
                    if (key == null) return;
                    key.SetValue("DisplayName", "Pi Desktop");
                    key.SetValue("DisplayVersion", appVersion);
                    key.SetValue("Publisher", "Pi Desktop");
                    key.SetValue("InstallLocation", installDir);
                    key.SetValue("UninstallString", "\"" + uninstallExe + "\" --uninstall");
                    key.SetValue("QuietUninstallString", "\"" + uninstallExe + "\" --uninstall --silent");
                    if (File.Exists(iconPath))
                        key.SetValue("DisplayIcon", iconPath);
                    key.SetValue("NoModify", 1, RegistryValueKind.DWord);
                    key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
                    key.SetValue("EstimatedSize", 420 * 1024, RegistryValueKind.DWord);
                }
            }
            catch
            {
                // Non-fatal
            }
        }

        public static void UnregisterAddRemovePrograms()
        {
            try
            {
                Registry.CurrentUser.DeleteSubKeyTree(UninstallRegKey, false);
            }
            catch
            {
                // Non-fatal
            }
        }

        public static void WritePortableConfig(string installDir, string appVersion, string piVersion)
        {
            string dataRoot = Path.Combine(installDir, "data");
            string piDataDir = Path.Combine(dataRoot, "pi");
            string[] dirs = {
                piDataDir,
                Path.Combine(dataRoot, "userData"),
                Path.Combine(dataRoot, "cache"),
                Path.Combine(dataRoot, "tmp"),
                Path.Combine(dataRoot, "npm-cache"),
                Path.Combine(dataRoot, "worktrees"),
                Path.Combine(installDir, "workspace")
            };
            foreach (string d in dirs) Directory.CreateDirectory(d);

            string markerPath = Path.Combine(installDir, "install-root.json");
            string markerJson = "{\n"
                + "  \"mode\": \"portable\",\n"
                + "  \"version\": \"" + EscapeJson(appVersion) + "\",\n"
                + "  \"piVersion\": \"" + EscapeJson(piVersion) + "\",\n"
                + "  \"installedAt\": \"" + DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ssZ") + "\"\n"
                + "}\n";
            File.WriteAllText(markerPath, markerJson, new UTF8Encoding(false));

            // Seed settings.json with bundled pi-hybrid-subagents on clean install
            string bundledSubagents = Path.Combine(installDir, "pi-runtime", "packages", "pi-hybrid-subagents");
            string settingsPath = Path.Combine(piDataDir, "settings.json");
            if (Directory.Exists(bundledSubagents) && !File.Exists(settingsPath))
            {
                string settingsJson = "{\n"
                    + "  \"packages\": [\n"
                    + "    \"" + EscapeJson(bundledSubagents) + "\"\n"
                    + "  ]\n"
                    + "}\n";
                File.WriteAllText(settingsPath, settingsJson, new UTF8Encoding(false));
            }
        }

        public static void ScheduleSelfDelete(string exePath, string optionalEmptyDir)
        {
            try
            {
                var sb = new StringBuilder();
                sb.Append("/c timeout /t 2 /nobreak >nul & del /f /q \"");
                sb.Append(exePath);
                sb.Append("\"");
                if (!string.IsNullOrEmpty(optionalEmptyDir))
                {
                    sb.Append(" & rmdir \"");
                    sb.Append(optionalEmptyDir);
                    sb.Append("\" 2>nul");
                }
                Process.Start(new ProcessStartInfo
                {
                    FileName = "cmd.exe",
                    Arguments = sb.ToString(),
                    CreateNoWindow = true,
                    UseShellExecute = false,
                    WindowStyle = ProcessWindowStyle.Hidden
                });
            }
            catch
            {
                // Ignore
            }
        }

        private static string EscapeJson(string raw)
        {
            if (raw == null) return "";
            return raw.Replace("\\", "\\\\").Replace("\"", "\\\"");
        }
    }
}
