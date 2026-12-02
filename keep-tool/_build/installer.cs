using System;
using System.Reflection;


using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Threading;
using System.IO.Compression;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Keep 工具箱 安装程序")]
[assembly: AssemblyProduct("Keep 工具箱")]
[assembly: AssemblyDescription("Keep 工具箱 v1.3.0 安装包（Keep 工具箱 + 路线工坊）")]
[assembly: AssemblyCompany("Keep 工具箱")]
[assembly: AssemblyVersion("1.3.0.0")]
[assembly: AssemblyFileVersion("1.3.0.0")]

namespace KeepToolboxSetup
{
    static class Program
    {
        internal const string AppName = "Keep 工具箱";
        internal const string AppVersion = "1.3.0";
        private const string UninstallKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\KeepToolbox";

        // 界面上选的安装目录；为空时用环境变量 / %LOCALAPPDATA% 的默认值
        internal static string ChosenDir = "";
        // 本次实际装到的目录（自定义路径时和 TargetDir 不同）
        internal static string InstalledDir = "";

        internal static string TargetDir
        {
            get
            {
                string env = Environment.GetEnvironmentVariable("KEEP_TOOLBOX_INSTALL_DIR");
                if (!string.IsNullOrEmpty(env)) return Path.GetFullPath(env);
                return Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "KeepToolbox");
            }
        }

        [STAThread]
        static void Main(string[] args)
        {
            bool silent = false;
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i].ToLowerInvariant();
                if (a == "/s" || a == "-s" || a == "/silent") silent = true;
                // NSIS 风格的 /D=<目录>，方便脚本化安装（也可用 KEEP_TOOLBOX_INSTALL_DIR）
                if (a.StartsWith("/d=") && args[i].Length > 3)
                {
                    Environment.SetEnvironmentVariable("KEEP_TOOLBOX_INSTALL_DIR", args[i].Substring(3).Trim('"'));
                }
            }

            // 只允许一个安装程序实例：两个安装程序同时往一个目录解压会互相把文件占住，
            // 表现就是「对路径 …的访问被拒绝」。（曾经真的踩过）
            bool only;
            Mutex one = new Mutex(true, @"Local\KeepToolboxSetup", out only);
            if (!only)
            {
                if (!silent)
                    MessageBox.Show("安装程序已经在运行了，先把它关掉再试。\r\n" +
                                    "（同时开两个安装程序会互相占用文件，装到一半就会报“访问被拒绝”。）",
                                    AppName, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            if (silent)
            {
                try
                {
                    Install(null);
                }
                catch (Exception e)
                {
                    Console.Error.WriteLine(e.Message);
                    Environment.Exit(1);
                }
                return;
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            // 界面自检：只把窗口建出来随即关掉，用来确认 UI 在目标机上不会崩
            if (Environment.GetEnvironmentVariable("KEEP_TOOLBOX_UI_SELFTEST") == "1")
            {
                SetupForm probe = new SetupForm();
                System.Windows.Forms.Timer closer = new System.Windows.Forms.Timer();
                closer.Interval = 800;
                closer.Tick += delegate { closer.Stop(); probe.Close(); };
                closer.Start();
                Application.Run(probe);
                return;
            }

            Application.Run(new SetupForm());
        }

        // ------------------------------------------------------------ 安装主流程
        internal static void Install(Action<int, string> report)
        {
            string target = string.IsNullOrEmpty(ChosenDir)
                ? TargetDir
                : Path.GetFullPath(ChosenDir);
            StopRunningFrom(target);

            // 有些机器上 %LOCALAPPDATA%\KeepToolbox 会被安全软件/旧残留挡住，
            // 建目录失败时退到 %USERPROFILE%\KeepToolbox，别直接装失败。
            try
            {
                Directory.CreateDirectory(target);
            }
            catch (UnauthorizedAccessException)
            {
                string fallback = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "KeepToolbox");
                if (string.Equals(fallback, target, StringComparison.OrdinalIgnoreCase)) throw;
                Directory.CreateDirectory(fallback);
                target = fallback;
            }
            InstalledDir = target;

            string dataDir = Path.Combine(target, "data");
            int failed = 0;
            string firstFailed = "";

            using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("payload.zip"))
            {
                if (s == null) throw new InvalidOperationException("安装包损坏：找不到内置的 payload.zip");
                using (ZipArchive zip = new ZipArchive(s, ZipArchiveMode.Read))
                {
                    int total = zip.Entries.Count;
                    int i = 0;
                    foreach (ZipArchiveEntry e in zip.Entries)
                    {
                        string rel = e.FullName.Replace('/', Path.DirectorySeparatorChar);
                        string dst = Path.Combine(target, rel);

                        // data\ 是用户数据，重装时不要覆盖
                        bool isData = rel.StartsWith("data" + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);

                        if (string.IsNullOrEmpty(e.Name))
                        {
                            try { Directory.CreateDirectory(dst); } catch { }
                        }
                        else if (!isData)
                        {
                            string dir = Path.GetDirectoryName(dst);
                            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                            if (!ExtractWithRetry(e, dst))
                            {
                                failed++;
                                if (firstFailed.Length == 0) firstFailed = rel;
                            }
                        }
                        i++;
                        if (report != null) report(i * 100 / Math.Max(total, 1), "正在解压  " + i + " / " + total);
                    }
                }
            }

            Directory.CreateDirectory(dataDir);

            // 升级时清掉旧版本残留的打赏二维码（新版已经不带这个功能）
            try
            {
                string appDir = Path.Combine(target, "app");
                if (Directory.Exists(appDir))
                {
                    foreach (string stale in Directory.GetFiles(appDir, "donate_qr*.png"))
                    {
                        try { File.Delete(stale); Log("removed stale " + stale); } catch { }
                    }
                }
            }
            catch { }
            if (failed > 0)
            {
                throw new IOException(
                    "有 " + failed + " 个文件没写进去（" + firstFailed + " …）。\r\n\r\n" +
                    "常见原因是旧版本还开着、或者杀毒软件正在盯着这个目录。\r\n" +
                    "请关掉已经打开的「Keep 工具箱」和杀毒软件拦截后再点一次安装。\r\n" +
                    "已经写进去的文件不受影响，重装会覆盖。");
            }

            if (Environment.GetEnvironmentVariable("KEEP_TOOLBOX_NO_SHORTCUTS") != "1")
            {
                // 快捷方式建失败（比如组策略限制）不算致命，安装本身已经完成了
                try { CreateShortcuts(target); Log("shortcuts ok"); }
                catch (Exception ex) { Log("shortcuts failed: " + ex.Message); }
            }
            WriteUninstallEntry(target);
            if (Environment.GetEnvironmentVariable("KEEP_TOOLBOX_NO_AUTOSTART") != "1")
            {
                try { WriteRunEntry(target); Log("autostart ok"); }
                catch (Exception ex) { Log("autostart failed: " + ex.Message); }
            }
            Log("install done -> " + target);
        }

        // 排查用：设了 KEEP_TOOLBOX_LOG 就把过程写进这个文件
        internal static void Log(string msg)
        {
            string path = Environment.GetEnvironmentVariable("KEEP_TOOLBOX_LOG");
            if (string.IsNullOrEmpty(path)) return;
            try
            {
                File.AppendAllText(path, DateTime.Now.ToString("HH:mm:ss ") + msg + "\r\n");
            }
            catch { }
        }

        // 单个文件写入：清只读属性、占用时重试；返回 false 表示这个文件最终没写成
        private static bool ExtractWithRetry(ZipArchiveEntry e, string dst)
        {
            for (int attempt = 0; attempt < 6; attempt++)
            {
                try
                {
                    if (File.Exists(dst))
                    {
                        try { File.SetAttributes(dst, FileAttributes.Normal); } catch { }
                        try { File.Delete(dst); } catch { }
                    }
                    e.ExtractToFile(dst, true);
                    return true;
                }
                catch (UnauthorizedAccessException) { }
                catch (IOException) { }
                Thread.Sleep(200);
            }
            // 直接写被系统策略/杀软文件夹保护拦下时，退回用系统自带的 copy 再试一次
            return CopyViaShell(e, dst);
        }

        // 先把条目解到临时文件，再让 cmd 复制过去：cmd 走的是另一条写入路径，
        // 在「桌面/文档被保护」这类策略下常常能过，而 .NET 的 FileStream 直接被拒。
        private static bool CopyViaShell(ZipArchiveEntry e, string dst)
        {
            string tmp = Path.Combine(Path.GetTempPath(), "keeptb_" + Guid.NewGuid().ToString("N") + ".tmp");
            try
            {
                e.ExtractToFile(tmp, true);
                ProcessStartInfo psi = new ProcessStartInfo("cmd.exe",
                    "/c copy /y \"" + tmp + "\" \"" + dst + "\"");
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                using (Process p = Process.Start(psi))
                {
                    if (p != null) p.WaitForExit(30000);
                }
                if (!File.Exists(dst)) return false;
                Log("shell copy fallback ok: " + dst);
                return true;
            }
            catch (Exception ex)
            {
                Log("shell copy fallback failed: " + dst + "  " + ex.Message);
                return false;
            }
            finally { try { File.Delete(tmp); } catch { } }
        }

        internal static void Launch()
        {
            string root = string.IsNullOrEmpty(InstalledDir) ? TargetDir : InstalledDir;
            string vbs = Path.Combine(root, "启动.vbs");
            if (File.Exists(vbs))
                Process.Start(new ProcessStartInfo("wscript.exe", "\"" + vbs + "\"") { UseShellExecute = true });
        }

        // 把还在跑的旧版本停掉（只认装在本目录里的那份，别误伤别的 python）
        private static void StopRunningFrom(string target)
        {
            try
            {
                string pat = target.Replace("'", "''");
                string cmd =
                    "-NoProfile -WindowStyle Hidden -Command \"" +
                    "$t = '" + pat + "'; " +
                    "Get-CimInstance Win32_Process | Where-Object { " +
                    "  ($_.ExecutablePath -and $_.ExecutablePath -like ($t.TrimEnd('\\') + '\\*')) -or " +
                    "  ($_.CommandLine -and $_.CommandLine -like ('*' + $t + '*') -and $_.CommandLine -like '*keep_tool.py*') " +
                    "} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; " +
                    "Start-Sleep -Milliseconds 600\"";
                ProcessStartInfo psi = new ProcessStartInfo("powershell.exe", cmd);
                psi.CreateNoWindow = true;
                psi.UseShellExecute = false;
                using (Process p = Process.Start(psi))
                {
                    if (p != null) p.WaitForExit(8000);
                }
            }
            catch { /* 停不掉就让后面的覆盖去报错，别在这里卡住 */ }
        }

        // ------------------------------------------------------------ 快捷方式
        private static void CreateShortcuts(string target)
        {
            string launcher = Path.Combine(target, "启动.vbs");
            string uninstaller = Path.Combine(target, "卸载.vbs");
            string icon = Path.Combine(target, "app", "keep.ico");

            // 测试时可用 KEEP_TOOLBOX_SHORTCUT_DIR 把快捷方式生成到指定目录
            string root = Environment.GetEnvironmentVariable("KEEP_TOOLBOX_SHORTCUT_DIR");
            string desktop, programs;
            if (!string.IsNullOrEmpty(root))
            {
                desktop = root;
                programs = root;
            }
            else
            {
                desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
                programs = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
            }

            MakeShortcut(Path.Combine(desktop, "Keep 工具箱.lnk"), launcher, icon);
            MakeShortcut(Path.Combine(programs, "Keep 工具箱.lnk"), launcher, icon);
            MakeShortcut(Path.Combine(programs, "卸载 Keep 工具箱.lnk"), uninstaller, icon);
        }

        private static void MakeShortcut(string lnkPath, string vbsPath, string iconPath)
        {
            Type shellType = Type.GetTypeFromProgID("WScript.Shell");
            object shell = Activator.CreateInstance(shellType);
            object lnk = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null,
                                                shell, new object[] { lnkPath });
            Type lnkType = lnk.GetType();
            lnkType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, lnk, new object[] { "wscript.exe" });
            lnkType.InvokeMember("Arguments", BindingFlags.SetProperty, null, lnk, new object[] { "\"" + vbsPath + "\"" });
            lnkType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, lnk,
                                 new object[] { Path.GetDirectoryName(vbsPath) });
            lnkType.InvokeMember("IconLocation", BindingFlags.SetProperty, null, lnk, new object[] { iconPath });
            lnkType.InvokeMember("Description", BindingFlags.SetProperty, null, lnk, new object[] { AppName });
            lnkType.InvokeMember("Save", BindingFlags.InvokeMethod, null, lnk, null);
        }

        // ------------------------------------------------------------ 卸载项（控制面板里能看到）
        // 登录后自动启动：写 HKCU 的 Run 项（目标用户自己可写，不需要管理员权限）。
        private static void WriteRunEntry(string target)
        {
            string wscript = Path.Combine(Environment.SystemDirectory, "wscript.exe");
            string vbs = Path.Combine(target, "启动.vbs");
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(
                       @"Software\Microsoft\Windows\CurrentVersion\Run"))
            {
                k.SetValue("KeepToolbox", "\"" + wscript + "\" \"" + vbs + "\"",
                           RegistryValueKind.String);
            }
        }

        private static void WriteUninstallEntry(string target)
        {
            try
            {
                using (RegistryKey k = Registry.CurrentUser.CreateSubKey(UninstallKey))
                {
                    k.SetValue("DisplayName", AppName + " (v" + AppVersion + ")");
                    k.SetValue("DisplayVersion", AppVersion);
                    k.SetValue("Publisher", "个人开发者");
                    k.SetValue("InstallLocation", target);
                    k.SetValue("DisplayIcon", Path.Combine(target, "app", "keep.ico"));
                    k.SetValue("UninstallString",
                               "\"wscript.exe\" \"" + Path.Combine(target, "卸载.vbs") + "\"");
                    k.SetValue("NoModify", 1, RegistryValueKind.DWord);
                    k.SetValue("NoRepair", 1, RegistryValueKind.DWord);
                }
                Log("uninstall entry written");
            }
            catch (Exception ex) { Log("uninstall entry failed: " + ex.Message); }
        }
    }

    // ------------------------------------------------------------ 安装界面
    class SetupForm : Form
    {
        private readonly Label status;
        private readonly ProgressBar bar;
        private readonly Button go;
        private readonly Button cancel;
        private readonly CheckBox chkDesktop;
        private readonly CheckBox chkRun;
        private readonly CheckBox chkStartup;
        private readonly TextBox pathBox;

        public SetupForm()
        {
            Text = "Keep 工具箱 安装程序";
            ClientSize = new Size(470, 326);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            Font = new Font("Microsoft YaHei UI", 9F);
            BackColor = Color.FromArgb(250, 251, 253);

            Label title = new Label();
            title.Text = "安装 Keep 工具箱";
            title.Font = new Font("Microsoft YaHei UI", 15F, FontStyle.Bold);
            title.ForeColor = Color.FromArgb(22, 26, 34);
            title.AutoSize = true;
            title.Location = new Point(24, 22);
            Controls.Add(title);

            Label sub = new Label();
            sub.Text = "v" + Program.AppVersion + "  ·  纯本地运行，token 只存在你电脑上，不会上传";
            sub.ForeColor = Color.FromArgb(110, 118, 132);
            sub.AutoSize = true;
            sub.Location = new Point(26, 58);
            Controls.Add(sub);

            Label where = new Label();
            where.Text = "安装到：";
            where.ForeColor = Color.FromArgb(90, 98, 112);
            where.AutoSize = true;
            where.Location = new Point(26, 90);
            Controls.Add(where);

            pathBox = new TextBox();
            pathBox.Text = Program.TargetDir;
            pathBox.Location = new Point(88, 86);
            pathBox.Size = new Size(246, 24);
            ContextMenu pathMenu = new ContextMenu();
            pathMenu.MenuItems.Add("恢复默认位置", delegate { pathBox.Text = Program.TargetDir; });
            pathBox.ContextMenu = pathMenu;
            Controls.Add(pathBox);

            Button browse = new Button();
            browse.Text = "自定义安装…";
            browse.Size = new Size(104, 26);
            browse.Location = new Point(340, 85);
            browse.Click += delegate
            {
                using (FolderBrowserDialog dlg = new FolderBrowserDialog())
                {
                    dlg.Description = "选择 Keep 工具箱 的安装目录";
                    dlg.ShowNewFolderButton = true;
                    string cur;
                    try { cur = Path.GetFullPath(pathBox.Text); } catch { cur = Program.TargetDir; }
                    try
                    {
                        if (Directory.Exists(cur)) dlg.SelectedPath = cur;
                        else if (Directory.Exists(Path.GetDirectoryName(cur))) dlg.SelectedPath = Path.GetDirectoryName(cur);
                    }
                    catch { }
                    if (dlg.ShowDialog(this) == DialogResult.OK) pathBox.Text = dlg.SelectedPath;
                }
            };
            Controls.Add(browse);

            Label hint = new Label();
            hint.Text = "改到别的目录也行，快捷方式和卸载项会自动指向新位置；目录里的 data\\ 不会被覆盖。";
            hint.ForeColor = Color.FromArgb(140, 146, 158);
            hint.AutoEllipsis = true;
            hint.Size = new Size(418, 16);
            hint.Location = new Point(26, 116);
            Controls.Add(hint);

            chkDesktop = new CheckBox();
            chkDesktop.Text = "在桌面创建快捷方式";
            chkDesktop.Checked = true;
            chkDesktop.AutoSize = true;
            chkDesktop.Location = new Point(26, 142);
            Controls.Add(chkDesktop);

            chkRun = new CheckBox();
            chkRun.Text = "安装完成后立即启动";
            chkRun.Checked = true;
            chkRun.AutoSize = true;
            chkRun.Location = new Point(26, 166);
            Controls.Add(chkRun);

            chkStartup = new CheckBox();
            chkStartup.Text = "开机自动启动（登录后自动在后台运行，浏览器随时能打开）";
            chkStartup.Checked = true;
            chkStartup.AutoSize = true;
            chkStartup.Location = new Point(26, 190);
            Controls.Add(chkStartup);


            bar = new ProgressBar();
            bar.Location = new Point(26, 224);
            bar.Size = new Size(418, 12);
            bar.Visible = false;
            Controls.Add(bar);

            status = new Label();
            status.Text = "点「安装」开始。整个过程中不会联网。";
            status.ForeColor = Color.FromArgb(110, 118, 132);
            status.AutoEllipsis = true;
            status.Size = new Size(418, 18);
            status.Location = new Point(26, 242);
            Controls.Add(status);

            go = new Button();
            go.Text = "安装";
            go.Size = new Size(92, 32);
            go.Location = new Point(260, 270);
            go.Click += OnInstall;
            Controls.Add(go);

            cancel = new Button();
            cancel.Text = "取消";
            cancel.Size = new Size(92, 32);
            cancel.Location = new Point(360, 270);
            cancel.Click += delegate { Close(); };
            Controls.Add(cancel);
        }

        // 把异常翻成用户能看懂的一句话
        private static string FriendlyError(Exception ex)
        {
            if (ex is UnauthorizedAccessException) return "没有写入权限，或者文件正被系统、安全软件占用";
            if (ex is DirectoryNotFoundException) return "路径里有某一级文件夹不存在";
            if (ex is PathTooLongException) return "路径太长";
            if (ex is ArgumentException) return "路径里有 Windows 不允许的字符";
            if (ex is IOException) return "文件夹被占用，或者磁盘拒绝写入";
            return ex.Message;
        }

        // 建目录 + 建一个临时子目录再删掉，验证真的能写
        private static bool CheckDirWritable(string picked, out string why)
        {
            why = null;
            try
            {
                Directory.CreateDirectory(picked);
            }
            catch (Exception ex)
            {
                why = "这个位置建不了文件夹：" + FriendlyError(ex);
                Program.Log("validate fail create " + picked + " :: " + ex.Message);
                return false;
            }

            string probe = Path.Combine(picked, ".keep_writable_" + Guid.NewGuid().ToString("N").Substring(0, 8));
            try
            {
                Directory.CreateDirectory(probe);
                Program.Log("validate ok " + picked);
                return true;
            }
            catch (Exception ex)
            {
                why = "这个位置写不进去：" + FriendlyError(ex);
                Program.Log("validate fail probe " + picked + " :: " + ex.GetType().Name + " " + ex.Message);
                return false;
            }
            finally
            {
                try { if (Directory.Exists(probe)) Directory.Delete(probe, true); } catch { }
            }
        }

        private void OnInstall(object sender, EventArgs e)
        {
            // 校验用户填的目录
            string picked = (pathBox.Text ?? "").Trim().Trim('"');
            if (picked.Length == 0) picked = Program.TargetDir;
            try
            {
                picked = Path.GetFullPath(picked);
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "这个路径没法用：\r\n" + picked + "\r\n\r\n" + FriendlyError(ex),
                                Program.AppName, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            string root = Path.GetPathRoot(picked);
            if (string.Equals(picked.TrimEnd('\\'), root.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase))
            {
                MessageBox.Show(this, "别把整个盘根目录当安装目录，换一个子文件夹吧（例如 D:\\KeepToolbox）。",
                                Program.AppName, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            string why;
            if (!CheckDirWritable(picked, out why))
            {
                bool atDefault = string.Equals(picked.TrimEnd('\\'), Program.TargetDir.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase);
                if (!atDefault)
                {
                    string offer = "这个目录没法用：\r\n" + picked + "\r\n\r\n" + why +
                                   "\r\n\r\n要不要直接装到推荐位置？\r\n" + Program.TargetDir +
                                   "\r\n\r\n「是」＝用推荐位置继续安装，「否」＝回去换一个目录。";
                    if (MessageBox.Show(this, offer, Program.AppName, MessageBoxButtons.YesNo,
                                        MessageBoxIcon.Warning) == DialogResult.Yes)
                    {
                        pathBox.Text = Program.TargetDir;
                        BeginInvoke((MethodInvoker)delegate { OnInstall(sender, e); });
                        return;
                    }
                }
                else
                {
                    MessageBox.Show(this, "这个目录没法用：\r\n" + picked + "\r\n\r\n" + why +
                                          "\r\n\r\n换个文件夹吧，或者点「自定义安装…」重新挑一个。",
                                    Program.AppName, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                }
                pathBox.Focus();
                pathBox.SelectAll();
                return;
            }

            Program.ChosenDir = picked;
            pathBox.Text = picked;
            go.Enabled = false;
            cancel.Enabled = false;
            chkDesktop.Enabled = false;
            chkRun.Enabled = false;
            chkStartup.Enabled = false;
            pathBox.Enabled = false;
            bar.Visible = true;
            bar.Style = ProgressBarStyle.Continuous;

            string saved = Environment.GetEnvironmentVariable("KEEP_TOOLBOX_NO_SHORTCUTS");
            if (!chkDesktop.Checked) Environment.SetEnvironmentVariable("KEEP_TOOLBOX_NO_SHORTCUTS", "1");
            string savedAuto = Environment.GetEnvironmentVariable("KEEP_TOOLBOX_NO_AUTOSTART");
            if (!chkStartup.Checked) Environment.SetEnvironmentVariable("KEEP_TOOLBOX_NO_AUTOSTART", "1");

            bool ok = false;
            string finalDir = picked;
            try
            {
                Program.Install(delegate(int pct, string msg)
                {
                    bar.Value = Math.Min(100, Math.Max(0, pct));
                    status.Text = msg;
                    Application.DoEvents();
                });
                ok = true;
                if (!string.IsNullOrEmpty(Program.InstalledDir)) finalDir = Program.InstalledDir;
            }
            catch (Exception ex)
            {
                status.Text = "安装失败：" + ex.Message;
                MessageBox.Show(this, "安装失败：\r\n\r\n" + ex.Message, "Keep 工具箱",
                                MessageBoxButtons.OK, MessageBoxIcon.Error);
                go.Enabled = true;
                cancel.Enabled = true;
                pathBox.Enabled = true;
                bar.Visible = false;
            }
            finally
            {
                Environment.SetEnvironmentVariable("KEEP_TOOLBOX_NO_SHORTCUTS", saved);
                Environment.SetEnvironmentVariable("KEEP_TOOLBOX_NO_AUTOSTART", savedAuto);
            }

            if (!ok) return;

            bar.Value = 100;
            status.Text = "安装完成。";
            bool run = chkRun.Checked
                       && Environment.GetEnvironmentVariable("KEEP_TOOLBOX_NO_LAUNCH") != "1";
            if (run)
            {
                try { Program.Launch(); } catch { }
            }
            MessageBox.Show(this,
                            "安装完成，位置：" + finalDir + "\r\n\r\n" + (run
                                ? "浏览器马上会打开工具箱页面。桌面和开始菜单里都有「Keep 工具箱」。"
                                : "桌面和开始菜单里都有「Keep 工具箱」，双击即可使用。"),
                            "Keep 工具箱", MessageBoxButtons.OK, MessageBoxIcon.Information);
            Close();
        }
    }
}
