using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Imaging;

namespace PiDesktopSetup
{
    internal sealed class SetupController
    {
        private readonly Window _window;
        private readonly PayloadDescriptor _payload;
        private readonly bool _uninstallMode;
        private readonly string _exePath;
        private readonly string _uninstallRoot;

        private CancellationTokenSource _installCts;
        private bool _busy;
        private string _installedDir;

        // UI refs
        private readonly TextBlock _versionBadgeText;
        private readonly StackPanel _installStepper;
        private readonly StackPanel _uninstallSideNote;
        private readonly StackPanel _leftHighlights;
        private readonly Border _stepDot1, _stepDot2, _stepDot3;
        private readonly TextBlock _stepNum1, _stepNum2, _stepNum3;
        private readonly TextBlock _stepLabel1, _stepLabel2, _stepLabel3;

        private readonly Grid _pageConfigure, _pageProgress, _pageComplete, _pageUninstall, _pageUninstallDone;
        private readonly TextBox _installDirInput;
        private readonly TextBlock _spaceStatusText, _configErrorText;
        private readonly CheckBox _desktopShortcutToggle, _startMenuToggle, _launchAfterToggle, _keepDataToggle;
        private readonly Button _startInstallBtn, _cancelInstallBtn, _finishBtn;
        private readonly TextBlock _progressTitleText, _progressStageText, _progressPercentText, _progressCountText, _progressFileText;
        private readonly Border _progressFillBar;
        private readonly TextBlock _doneInstallDirText, _doneDataDirText, _doneKernelText;
        private readonly TextBlock _uninstallDirText, _uninstallDoneDetailText;

        public SetupController(Window window, PayloadDescriptor payload, bool forceUninstall, string exePath)
        {
            _window = window;
            _payload = payload;
            _exePath = exePath;
            _uninstallMode = forceUninstall || payload == null;
            _uninstallRoot = Path.GetDirectoryName(exePath) ?? "";

            _versionBadgeText = Find<TextBlock>("VersionBadgeText");
            _installStepper = Find<StackPanel>("InstallStepper");
            _uninstallSideNote = Find<StackPanel>("UninstallSideNote");
            _leftHighlights = Find<StackPanel>("LeftHighlights");
            _stepDot1 = Find<Border>("StepDot1");
            _stepDot2 = Find<Border>("StepDot2");
            _stepDot3 = Find<Border>("StepDot3");
            _stepNum1 = Find<TextBlock>("StepNum1");
            _stepNum2 = Find<TextBlock>("StepNum2");
            _stepNum3 = Find<TextBlock>("StepNum3");
            _stepLabel1 = Find<TextBlock>("StepLabel1");
            _stepLabel2 = Find<TextBlock>("StepLabel2");
            _stepLabel3 = Find<TextBlock>("StepLabel3");

            _pageConfigure = Find<Grid>("PageConfigure");
            _pageProgress = Find<Grid>("PageProgress");
            _pageComplete = Find<Grid>("PageComplete");
            _pageUninstall = Find<Grid>("PageUninstall");
            _pageUninstallDone = Find<Grid>("PageUninstallDone");

            _installDirInput = Find<TextBox>("InstallDirInput");
            _spaceStatusText = Find<TextBlock>("SpaceStatusText");
            _configErrorText = Find<TextBlock>("ConfigErrorText");
            _desktopShortcutToggle = Find<CheckBox>("DesktopShortcutToggle");
            _startMenuToggle = Find<CheckBox>("StartMenuToggle");
            _launchAfterToggle = Find<CheckBox>("LaunchAfterInstallToggle");
            _keepDataToggle = Find<CheckBox>("KeepDataToggle");
            _startInstallBtn = Find<Button>("StartInstallBtn");
            _cancelInstallBtn = Find<Button>("CancelInstallBtn");
            _finishBtn = Find<Button>("FinishBtn");

            _progressTitleText = Find<TextBlock>("ProgressTitleText");
            _progressStageText = Find<TextBlock>("ProgressStageText");
            _progressPercentText = Find<TextBlock>("ProgressPercentText");
            _progressCountText = Find<TextBlock>("ProgressCountText");
            _progressFileText = Find<TextBlock>("ProgressFileText");
            _progressFillBar = Find<Border>("ProgressFillBar");

            _doneInstallDirText = Find<TextBlock>("DoneInstallDirText");
            _doneDataDirText = Find<TextBlock>("DoneDataDirText");
            _doneKernelText = Find<TextBlock>("DoneKernelText");
            _uninstallDirText = Find<TextBlock>("UninstallDirText");
            _uninstallDoneDetailText = Find<TextBlock>("UninstallDoneDetailText");

            WireEvents();
            InitializeState();
        }

        private T Find<T>(string name) where T : class
        {
            return _window.FindName(name) as T;
        }

        private void WireEvents()
        {
            MouseButtonEventHandler drag = (s, e) =>
            {
                if (e.LeftButton == MouseButtonState.Pressed)
                {
                    try { _window.DragMove(); } catch { /* ignore */ }
                }
            };
            Find<FrameworkElement>("TopDragRegion").MouseLeftButtonDown += drag;
            Find<FrameworkElement>("LeftDragRegion").MouseLeftButtonDown += drag;

            Find<Button>("MinimizeBtn").Click += (s, e) => _window.WindowState = WindowState.Minimized;
            Find<Button>("CloseBtn").Click += (s, e) => TryClose();
            Find<Button>("CancelConfigBtn").Click += (s, e) => _window.Close();
            Find<Button>("CancelUninstallBtn").Click += (s, e) => _window.Close();
            Find<Button>("CloseUninstallDoneBtn").Click += (s, e) => _window.Close();

            Find<Button>("BrowseBtn").Click += (s, e) =>
            {
                string picked = WindowsShell.BrowseForFolder(_installDirInput.Text);
                if (!string.IsNullOrWhiteSpace(picked))
                {
                    string name = Path.GetFileName(picked.TrimEnd('\\', '/'));
                    if (!string.Equals(name, "PiDesktop", StringComparison.OrdinalIgnoreCase) &&
                        !string.Equals(name, "Pi Desktop", StringComparison.OrdinalIgnoreCase))
                    {
                        picked = Path.Combine(picked, "PiDesktop");
                    }
                    _installDirInput.Text = picked;
                }
            };

            _installDirInput.TextChanged += (s, e) => RefreshDiskSpace();
            _startInstallBtn.Click += async (s, e) => await StartInstallAsync();
            _cancelInstallBtn.Click += (s, e) =>
            {
                if (_installCts != null && !_installCts.IsCancellationRequested)
                {
                    _cancelInstallBtn.IsEnabled = false;
                    _progressStageText.Text = "正在中止并清理临时文件…";
                    _installCts.Cancel();
                }
            };

            _launchAfterToggle.Checked += (s, e) => _finishBtn.Content = "完成并启动";
            _launchAfterToggle.Unchecked += (s, e) => _finishBtn.Content = "完成";

            Find<Button>("OpenDirBtn").Click += (s, e) =>
            {
                if (!string.IsNullOrEmpty(_installedDir) && Directory.Exists(_installedDir))
                {
                    try { Process.Start("explorer.exe", "\"" + _installedDir + "\""); } catch { /* ignore */ }
                }
            };

            _finishBtn.Click += (s, e) =>
            {
                if (_launchAfterToggle.IsChecked == true && !string.IsNullOrEmpty(_installedDir))
                {
                    string appExe = Path.Combine(_installedDir, "app", "Pi Desktop.exe");
                    if (File.Exists(appExe))
                    {
                        try
                        {
                            Process.Start(new ProcessStartInfo
                            {
                                FileName = appExe,
                                WorkingDirectory = Path.Combine(_installedDir, "app"),
                                UseShellExecute = true
                            });
                        }
                        catch { /* ignore */ }
                    }
                }
                _window.Close();
            };

            Find<Button>("ConfirmUninstallBtn").Click += async (s, e) => await StartUninstallAsync();
        }

        private void InitializeState()
        {
            if (_payload != null)
            {
                _versionBadgeText.Text = string.Format("v{0} · 内置 Pi {1}", _payload.AppVersion, _payload.PiVersion);
                _doneKernelText.Text = string.Format("Pi {0} · 混合子代理扩展", _payload.PiVersion);
            }
            else
            {
                _versionBadgeText.Text = "卸载程序";
            }

            if (_uninstallMode)
            {
                _window.Title = "卸载 Pi Desktop";
                _installStepper.Visibility = Visibility.Collapsed;
                _leftHighlights.Visibility = Visibility.Collapsed;
                _uninstallSideNote.Visibility = Visibility.Visible;
                _uninstallDirText.Text = _uninstallRoot;
                ShowPage(_pageUninstall);
            }
            else
            {
                _installDirInput.Text = WindowsShell.PickDefaultInstallDir();
                RefreshDiskSpace();
                SetStep(1);
                ShowPage(_pageConfigure);
            }
        }

        private void TryClose()
        {
            if (_busy)
            {
                var r = MessageBox.Show(_window, "操作正在进行中，确定要中止吗？", "Pi Desktop", MessageBoxButton.YesNo, MessageBoxImage.Question);
                if (r != MessageBoxResult.Yes) return;
                if (_installCts != null) _installCts.Cancel();
            }
            _window.Close();
        }

        private void ShowPage(Grid target)
        {
            _pageConfigure.Visibility = target == _pageConfigure ? Visibility.Visible : Visibility.Collapsed;
            _pageProgress.Visibility = target == _pageProgress ? Visibility.Visible : Visibility.Collapsed;
            _pageComplete.Visibility = target == _pageComplete ? Visibility.Visible : Visibility.Collapsed;
            _pageUninstall.Visibility = target == _pageUninstall ? Visibility.Visible : Visibility.Collapsed;
            _pageUninstallDone.Visibility = target == _pageUninstallDone ? Visibility.Visible : Visibility.Collapsed;
        }

        private void SetStep(int activeStep)
        {
            var blue = (Brush)_window.Resources["AccentBlue"];
            var green = (Brush)_window.Resources["SuccessGreen"];
            var mutedDot = new SolidColorBrush(Color.FromRgb(0xE2, 0xE8, 0xF0));
            var primary = (Brush)_window.Resources["InkPrimary"];
            var muted = (Brush)_window.Resources["InkMuted"];
            var white = Brushes.White;

            Action<int, Border, TextBlock, TextBlock, string> apply = (idx, dot, num, label, digit) =>
            {
                if (idx < activeStep)
                {
                    dot.Background = green;
                    num.Text = "✓";
                    num.Foreground = white;
                    label.Foreground = primary;
                    label.FontWeight = FontWeights.Medium;
                }
                else if (idx == activeStep)
                {
                    dot.Background = blue;
                    num.Text = digit;
                    num.Foreground = white;
                    label.Foreground = primary;
                    label.FontWeight = FontWeights.SemiBold;
                }
                else
                {
                    dot.Background = mutedDot;
                    num.Text = digit;
                    num.Foreground = muted;
                    label.Foreground = muted;
                    label.FontWeight = FontWeights.Normal;
                }
            };

            apply(1, _stepDot1, _stepNum1, _stepLabel1, "1");
            apply(2, _stepDot2, _stepNum2, _stepLabel2, "2");
            apply(3, _stepDot3, _stepNum3, _stepLabel3, "3");
        }

        private void RefreshDiskSpace()
        {
            _configErrorText.Text = "";
            string raw = (_installDirInput.Text ?? "").Trim();
            if (string.IsNullOrEmpty(raw) || !Path.IsPathRooted(raw))
            {
                _spaceStatusText.Text = "请输入完整的安装路径";
                _spaceStatusText.Foreground = (Brush)_window.Resources["DangerRed"];
                _startInstallBtn.IsEnabled = false;
                return;
            }
            long freeBytes;
            if (!WindowsShell.TryGetFreeBytes(raw, out freeBytes))
            {
                _spaceStatusText.Text = "所选磁盘不可用";
                _spaceStatusText.Foreground = (Brush)_window.Resources["DangerRed"];
                _startInstallBtn.IsEnabled = false;
                return;
            }
            bool enough = freeBytes >= 500L * 1024 * 1024;
            _spaceStatusText.Text = "可用空间 " + WindowsShell.FormatBytes(freeBytes);
            _spaceStatusText.Foreground = enough
                ? (Brush)_window.Resources["InkMuted"]
                : (Brush)_window.Resources["DangerRed"];
            _startInstallBtn.IsEnabled = enough;
            if (!enough) _configErrorText.Text = "目标磁盘剩余空间不足（建议至少 500 MB）。";
        }

        private void UpdateProgress(int pct, string stage, string countText, string currentFile)
        {
            _window.Dispatcher.BeginInvoke(new Action(() =>
            {
                int clamped = Math.Max(0, Math.Min(100, pct));
                _progressPercentText.Text = clamped + "%";
                if (stage != null) _progressStageText.Text = stage;
                if (countText != null) _progressCountText.Text = countText;
                if (currentFile != null) _progressFileText.Text = currentFile;
                double trackWidth = 420.0;
                var parent = _progressFillBar.Parent as FrameworkElement;
                if (parent != null && parent.ActualWidth > 0) trackWidth = parent.ActualWidth;
                _progressFillBar.Width = trackWidth * (clamped / 100.0);
            }));
        }

        private async Task StartInstallAsync()
        {
            if (_busy || _payload == null) return;
            string targetDir = (_installDirInput.Text ?? "").Trim();
            bool createDesktop = _desktopShortcutToggle.IsChecked == true;
            bool createStartMenu = _startMenuToggle.IsChecked == true;

            try
            {
                targetDir = Path.GetFullPath(targetDir);
            }
            catch
            {
                _configErrorText.Text = "安装目录路径无效。";
                return;
            }

            _busy = true;
            _installCts = new CancellationTokenSource();
            _cancelInstallBtn.IsEnabled = true;
            SetStep(2);
            ShowPage(_pageProgress);
            UpdateProgress(2, "正在准备安装目录…", "初始化中", targetDir);

            try
            {
                await Task.Run(() => RunInstallCore(_payload, targetDir, createDesktop, createStartMenu, _installCts.Token, UpdateProgress));

                _installedDir = targetDir;
                _doneInstallDirText.Text = targetDir;
                _doneDataDirText.Text = Path.Combine(targetDir, "data");
                SetStep(3);
                ShowPage(_pageComplete);
            }
            catch (OperationCanceledException)
            {
                _configErrorText.Text = "已取消安装。";
                SetStep(1);
                ShowPage(_pageConfigure);
            }
            catch (Exception ex)
            {
                _configErrorText.Text = "安装失败：" + ex.Message;
                SetStep(1);
                ShowPage(_pageConfigure);
            }
            finally
            {
                _busy = false;
                if (_installCts != null) { _installCts.Dispose(); _installCts = null; }
            }
        }

        private async Task StartUninstallAsync()
        {
            if (_busy) return;
            bool keepData = _keepDataToggle.IsChecked == true;
            string root = _uninstallRoot;
            _busy = true;
            _progressTitleText.Text = "正在卸载 Pi Desktop";
            _cancelInstallBtn.Visibility = Visibility.Collapsed;
            ShowPage(_pageProgress);
            UpdateProgress(15, "正在移除快捷方式与注册项…", "步骤 1 / 3", "");

            try
            {
                await Task.Run(() => RunUninstallCore(root, _exePath, keepData, UpdateProgress));
                _uninstallDoneDetailText.Text = keepData
                    ? "已移除应用本体与快捷方式，个人数据保留在 data 目录中。"
                    : "已彻底移除应用本体、个人数据与全部快捷方式。";
                ShowPage(_pageUninstallDone);
            }
            catch (Exception ex)
            {
                MessageBox.Show(_window, "卸载过程中出现错误：" + ex.Message, "Pi Desktop", MessageBoxButton.OK, MessageBoxImage.Error);
                ShowPage(_pageUninstall);
            }
            finally
            {
                _busy = false;
            }
        }

        public static void RunInstallCore(
            PayloadDescriptor payload,
            string targetDir,
            bool createDesktop,
            bool createStartMenu,
            CancellationToken cancel,
            Action<int, string, string, string> progress)
        {
            Directory.CreateDirectory(targetDir);

            // Clean stale app/ and pi-runtime/ on upgrade while ALWAYS preserving user data/!
            foreach (string sub in new[] { "app", "pi-runtime" })
            {
                string subPath = Path.Combine(targetDir, sub);
                if (Directory.Exists(subPath))
                {
                    if (progress != null) progress(4, "正在清理旧版本程序文件…", "保留 data/ 数据", subPath);
                    try
                    {
                        Directory.Delete(subPath, true);
                    }
                    catch (UnauthorizedAccessException)
                    {
                        throw new InvalidOperationException("检测到 Pi Desktop 正在运行，请先关闭所有 Pi Desktop 窗口后再重新点击安装。");
                    }
                    catch (IOException)
                    {
                        throw new InvalidOperationException("检测到旧版程序文件正被占用，请先关闭正在运行的 Pi Desktop 窗口后再试。");
                    }
                }
            }

            PayloadReader.ExtractToDirectory(payload, targetDir, cancel, (idx, total, entryName) =>
            {
                int pct = 6 + (int)Math.Round((idx / (double)Math.Max(1, total)) * 82.0);
                string stage = entryName.StartsWith("pi-runtime/", StringComparison.OrdinalIgnoreCase)
                    ? "正在部署内置 Pi 内核与子代理扩展…"
                    : "正在解压 Pi Desktop 主程序…";
                if (progress != null)
                {
                    progress(pct, stage, string.Format("{0:N0} / {1:N0} 个文件", idx, total), entryName);
                }
            });

            cancel.ThrowIfCancellationRequested();
            if (progress != null) progress(91, "正在初始化便携目录与默认配置…", "配置 data/", "install-root.json");
            WindowsShell.WritePortableConfig(targetDir, payload.AppVersion, payload.PiVersion);

            if (progress != null) progress(95, "正在生成卸载程序与快捷方式…", "收尾中", "Uninstall.exe");
            string uninstallExe = Path.Combine(targetDir, "Uninstall.exe");
            PayloadReader.WriteUninstallerStub(payload, uninstallExe);

            string appExe = Path.Combine(targetDir, "app", "Pi Desktop.exe");
            string iconPath = Path.Combine(targetDir, "app", "resources", "icon.ico");
            if (!File.Exists(iconPath)) iconPath = appExe;

            if (createDesktop)
            {
                WindowsShell.CreateShortcut(
                    WindowsShell.DesktopShortcutPath(),
                    appExe,
                    Path.Combine(targetDir, "app"),
                    iconPath,
                    "Pi Desktop — 内置 Pi 内核的智能体工作台");
            }
            if (createStartMenu)
            {
                string menuDir = WindowsShell.StartMenuFolderPath();
                WindowsShell.CreateShortcut(
                    Path.Combine(menuDir, "Pi Desktop.lnk"),
                    appExe,
                    Path.Combine(targetDir, "app"),
                    iconPath,
                    "Pi Desktop");
                WindowsShell.CreateShortcut(
                    Path.Combine(menuDir, "卸载 Pi Desktop.lnk"),
                    uninstallExe,
                    targetDir,
                    iconPath,
                    "卸载 Pi Desktop");
            }

            WindowsShell.RegisterAddRemovePrograms(targetDir, payload.AppVersion, uninstallExe, iconPath);
            if (progress != null) progress(100, "安装完成", "全部文件已就绪", targetDir);
        }

        public static void RunUninstallCore(string installDir, string selfExePath, bool keepData, Action<int, string, string, string> progress)
        {
            string desktopLnk = WindowsShell.DesktopShortcutPath();
            if (File.Exists(desktopLnk)) { try { File.Delete(desktopLnk); } catch { } }
            string startDir = WindowsShell.StartMenuFolderPath();
            if (Directory.Exists(startDir)) { try { Directory.Delete(startDir, true); } catch { } }
            WindowsShell.UnregisterAddRemovePrograms();

            if (progress != null) progress(45, "正在移除主程序与内置内核…", "步骤 2 / 3", "app/");
            foreach (string sub in new[] { "app", "pi-runtime" })
            {
                string p = Path.Combine(installDir, sub);
                if (Directory.Exists(p)) Directory.Delete(p, true);
            }
            string marker = Path.Combine(installDir, "install-root.json");
            if (File.Exists(marker)) File.Delete(marker);

            if (!keepData)
            {
                if (progress != null) progress(80, "正在清理 data 与工作目录…", "步骤 3 / 3", "data/");
                foreach (string sub in new[] { "data", "workspace" })
                {
                    string p = Path.Combine(installDir, sub);
                    if (Directory.Exists(p)) Directory.Delete(p, true);
                }
            }

            if (progress != null) progress(100, "卸载完成", "清理完成", installDir);
            WindowsShell.ScheduleSelfDelete(selfExePath, keepData ? null : installDir);
        }
    }

    internal static class Program
    {
        [STAThread]
        public static int Main(string[] args)
        {
            string exePath = Assembly.GetExecutingAssembly().Location;
            bool silent = false;
            bool forceUninstall = false;
            bool noShortcuts = false;
            bool keepData = true;
            string cliDir = null;
            string screenshotPath = null;

            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (string.Equals(a, "--silent", StringComparison.OrdinalIgnoreCase)) silent = true;
                else if (string.Equals(a, "--uninstall", StringComparison.OrdinalIgnoreCase)) forceUninstall = true;
                else if (string.Equals(a, "--no-shortcuts", StringComparison.OrdinalIgnoreCase)) noShortcuts = true;
                else if (string.Equals(a, "--purge-data", StringComparison.OrdinalIgnoreCase)) keepData = false;
                else if (string.Equals(a, "--dir", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length) cliDir = args[++i];
                else if (string.Equals(a, "--screenshot-preview", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length) screenshotPath = args[++i];
            }

            PayloadDescriptor payload = PayloadReader.Inspect(exePath);

            if (silent)
            {
                try
                {
                    if (forceUninstall || payload == null)
                    {
                        string root = !string.IsNullOrWhiteSpace(cliDir) ? Path.GetFullPath(cliDir) : (Path.GetDirectoryName(exePath) ?? "");
                        SetupController.RunUninstallCore(root, exePath, keepData, null);
                        return 0;
                    }
                    string target = !string.IsNullOrWhiteSpace(cliDir) ? Path.GetFullPath(cliDir) : WindowsShell.PickDefaultInstallDir();
                    SetupController.RunInstallCore(payload, target, !noShortcuts, !noShortcuts, CancellationToken.None, null);
                    return 0;
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine(ex.ToString());
                    return 1;
                }
            }

            var app = new Application();
            Window win;
            using (Stream xamlStream = Assembly.GetExecutingAssembly().GetManifestResourceStream("InstallerWindow.xaml"))
            {
                if (xamlStream == null)
                {
                    MessageBox.Show("安装程序界面资源缺失。", "Pi Desktop", MessageBoxButton.OK, MessageBoxImage.Error);
                    return 2;
                }
                win = (Window)XamlReader.Load(xamlStream);
            }

            // Load embedded window icon if present
            using (Stream iconStream = Assembly.GetExecutingAssembly().GetManifestResourceStream("pi-desktop.ico"))
            {
                if (iconStream != null)
                {
                    var ms = new MemoryStream();
                    iconStream.CopyTo(ms);
                    ms.Position = 0;
                    win.Icon = BitmapFrame.Create(ms, BitmapCreateOptions.PreservePixelFormat, BitmapCacheOption.OnLoad);
                }
            }

            new SetupController(win, payload, forceUninstall, exePath);

            if (!string.IsNullOrWhiteSpace(screenshotPath))
            {
                win.ContentRendered += (s, e) =>
                {
                    try
                    {
                        win.UpdateLayout();
                        var dpi = VisualTreeHelper.GetDpi(win);
                        int pxW = (int)Math.Ceiling(win.ActualWidth * dpi.DpiScaleX);
                        int pxH = (int)Math.Ceiling(win.ActualHeight * dpi.DpiScaleY);
                        var rtb = new RenderTargetBitmap(pxW, pxH, dpi.PixelsPerInchX, dpi.PixelsPerInchY, PixelFormats.Pbgra32);
                        rtb.Render(win);
                        var enc = new PngBitmapEncoder();
                        enc.Frames.Add(BitmapFrame.Create(rtb));
                        string dir = Path.GetDirectoryName(Path.GetFullPath(screenshotPath));
                        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                        using (var fs = File.Create(screenshotPath)) enc.Save(fs);
                    }
                    finally
                    {
                        win.Close();
                    }
                };
            }

            app.Run(win);
            return 0;
        }
    }
}
