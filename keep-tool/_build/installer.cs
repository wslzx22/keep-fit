using System;
using System.Reflection;
using System.Management;
using System.Text.RegularExpressions;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Threading;
using System.IO.Compression;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Keep 工具箱 安装程序")]
[assembly: AssemblyProduct("Keep 工具箱")]
[assembly: AssemblyDescription("Keep 工具箱 v__APP_VERSION__ 安装包（Keep 工具箱 + 路线工坊）")]
[assembly: AssemblyCompany("Keep 工具箱")]
[assembly: AssemblyVersion("__APP_VERSION__.0")]
[assembly: AssemblyFileVersion("__APP_VERSION__.0")]

namespace KeepToolboxSetup
{
    static class Program
    {
        internal const string AppName = "Keep 工具箱";
        internal const string AppVersion = "__APP_VERSION__";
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
            target = ValidateTarget(target);
            InstalledDir = target;
            string dataDir = Path.Combine(target, "data");
            RejectLink(dataDir);
            bool existing = IsInstalled(target);
            string pending = Path.Combine(target, ".KeepToolbox.installing");
            RejectLink(pending);

            int failed = 0;
            string firstFailed = "";

            using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("payload.zip"))
            {
                if (s == null) throw new InvalidOperationException("安装包损坏：找不到内置的 payload.zip");
                using (ZipArchive zip = new ZipArchive(s, ZipArchiveMode.Read))
                {
                    // 先检查完整目录树，再停旧版本和写文件。任何链接或越界路径均中止。
                    foreach (ZipArchiveEntry e in zip.Entries) CheckedDestination(target, e.FullName);
                    Directory.CreateDirectory(target);
                    if (existing) StopRunningFrom(target);
                    if (!File.Exists(pending)) File.WriteAllText(pending, "KeepToolbox setup");
                    int total = zip.Entries.Count;
                    int i = 0;
                    foreach (ZipArchiveEntry e in zip.Entries)
                    {
                        string rel = e.FullName.Replace('/', Path.DirectorySeparatorChar);
                        string dst = CheckedDestination(target, rel);

                        if (!string.IsNullOrEmpty(e.Name))
                        {
                            Directory.CreateDirectory(Path.GetDirectoryName(dst));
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

            if (failed > 0)
            {
                throw new IOException(
                    "有 " + failed + " 个文件没写进去（" + firstFailed + " …）。\r\n\r\n" +
                    "常见原因是旧版本还开着、或者杀毒软件正在盯着这个目录。\r\n" +
                    "请关闭正在运行的工具箱并检查安装目录写入权限，再重试。\r\n" +
                    "已经写进去的文件不受影响，重装会覆盖。");
            }

            File.Delete(pending);
            // Silent extraction for offline validation or a portable copy. Leave Windows
            // settings, the existing uninstall registration and shortcuts untouched.
            if (report == null && Environment.GetEnvironmentVariable("KEEP_TOOLBOX_EXTRACT_ONLY") == "1")
                return;
            if (Environment.GetEnvironmentVariable("KEEP_TOOLBOX_NO_SHORTCUTS") != "1")
            {
                // 快捷方式建失败（比如组策略限制）不算致命，安装本身已经完成了
                try { CreateShortcuts(target); Log("shortcuts ok"); }
                catch (Exception ex) { Log("shortcuts failed: " + ex.Message); }
            }
            WriteUninstallEntry(target);
            // 只在交互安装时应用用户勾选状态，静默升级保留原设置。
            if (report != null)
            {
                try { SetRunEntry(target, Environment.GetEnvironmentVariable("KEEP_TOOLBOX_NO_AUTOSTART") != "1"); }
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

        private static bool IsInstalled(string root)
        {
            return File.Exists(Path.Combine(root, "app", "keep_tool.py")) &&
                   File.Exists(Path.Combine(root, "py", "pythonw.exe")) &&
                   File.Exists(Path.Combine(root, "启动.vbs")) &&
                   File.Exists(Path.Combine(root, "卸载.vbs"));
        }

        private static void RejectLink(string path)
        {
            try
            {
                if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                    throw new InvalidOperationException("请选择不含符号链接或联接点的安装目录。");
            }
            catch (FileNotFoundException) { }
            catch (DirectoryNotFoundException) { }
        }

        internal static string ValidateTarget(string value)
        {
            string root = Path.GetFullPath(value).TrimEnd('\\');
            if (!Regex.IsMatch(root, @"^[A-Za-z]:\\.") || root.Contains("%"))
                throw new InvalidOperationException("请选择本地磁盘中的独立文件夹，路径不能含百分号。");
            for (DirectoryInfo d = new DirectoryInfo(root); d != null; d = d.Parent)
                RejectLink(d.FullName);
            string marker = Path.Combine(root, ".KeepToolbox.installing");
            RejectLink(marker);
            if (Directory.Exists(root) && !IsInstalled(root) &&
                !(File.Exists(marker) && File.ReadAllText(marker) == "KeepToolbox setup"))
            {
                // 卸载后可能只保留 data 或旧版 Python 缓存。禁止覆盖非本工具的已有文件。
                foreach (string item in Directory.GetFileSystemEntries(root))
                {
                    if (string.Equals(Path.GetFileName(item), "data", StringComparison.OrdinalIgnoreCase) &&
                        Directory.Exists(item)) continue;
                    throw new InvalidOperationException("所选目录已有其他文件，请选择空目录或现有的 Keep 工具箱目录。");
                }
            }
            return root;
        }

        private static string CheckedDestination(string root, string name)
        {
            if (Path.IsPathRooted(name) || name.Contains(":"))
                throw new InvalidDataException("安装文件路径无效。");
            string path = root;
            foreach (string part in name.Replace('/', '\\').Split('\\'))
            {
                if (part == "" || part == "." || part == ".." ||
                    (path == root && part.Equals("data", StringComparison.OrdinalIgnoreCase)))
                    throw new InvalidDataException("安装包包含非法目录。");
                path = Path.Combine(path, part);
                RejectLink(path);
            }
            string full = Path.GetFullPath(path);
            if (!full.StartsWith(root + "\\", StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("安装文件路径超出安装目录。");
            return full;
        }

        // 单个文件先写入同目录临时文件，再替换旧文件。写入失败时保留旧文件。
        private static bool ExtractWithRetry(ZipArchiveEntry e, string dst)
        {
            string tmp = Path.Combine(Path.GetDirectoryName(dst), Guid.NewGuid().ToString("N") + ".tmp");
            try
            {
                e.ExtractToFile(tmp, false);
                for (int attempt = 0; attempt < 6; attempt++)
                {
                    try
                    {
                        RejectLink(dst);
                        if (File.Exists(dst)) File.Replace(tmp, dst, null);
                        else File.Move(tmp, dst);
                        return true;
                    }
                    catch (UnauthorizedAccessException) { }
                    catch (IOException) { }
                    Thread.Sleep(200);
                }
                return false;
            }
            finally { if (File.Exists(tmp)) File.Delete(tmp); }
        }

        internal static void Launch()
        {
            string root = string.IsNullOrEmpty(InstalledDir) ? TargetDir : InstalledDir;
            string vbs = Path.Combine(root, "启动.vbs");
            if (File.Exists(vbs))
                Process.Start(new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "wscript.exe"), "\"" + vbs + "\"") { UseShellExecute = true });
        }

        private static bool RunsScript(string command, string exe, string script)
        {
            string pattern = "^\\s*\"?" + Regex.Escape(exe) + "\"?\\s+\"?" + Regex.Escape(script) + "\"?\\s*$";
            return Regex.IsMatch(command, pattern, RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        }

        // 仅处理本安装内置解释器，且命令行必须精确匹配工具箱入口脚本。
        private static void StopRunningFrom(string target)
        {
            string python = Path.Combine(target, "py", "python.exe");
            string pythonw = Path.Combine(target, "py", "pythonw.exe");
            string tool = Path.Combine(target, "app", "keep_tool.py");
            string node = Path.Combine(target, "app", "node", "node.exe");
            string server = Path.Combine(target, "app", "fit-route-studio", "src", "server.js");
            StringComparer cmp = StringComparer.OrdinalIgnoreCase;
            try
            {
                using (var search = new ManagementObjectSearcher(
                    "SELECT ProcessId, ExecutablePath, CommandLine FROM Win32_Process " +
                    "WHERE Name='python.exe' OR Name='pythonw.exe' OR Name='node.exe'"))
                using (var results = search.Get())
                foreach (ManagementObject item in results)
                {
                    string exe = (string)item["ExecutablePath"];
                    string command = (string)item["CommandLine"];
                    if (string.IsNullOrEmpty(exe) || string.IsNullOrEmpty(command)) continue;
                    bool match = ((cmp.Equals(exe, python) || cmp.Equals(exe, pythonw)) &&
                                  RunsScript(command, exe, tool)) ||
                        (cmp.Equals(exe, node) && (RunsScript(command, exe, server) ||
                         RunsScript(command, exe, @"src\server.js") || RunsScript(command, exe, "src/server.js")));
                    if (!match) continue;
                    try
                    {
                        using (Process p = Process.GetProcessById(Convert.ToInt32(item["ProcessId"])))
                        {
                            if (p.HasExited || !cmp.Equals(p.MainModule.FileName, exe)) continue;
                            p.Kill();
                            p.WaitForExit(5000);
                        }
                    }
                    catch (Exception ex) { Log("stop failed: " + ex.Message); }
                }
            }
            catch (Exception ex) { Log("service check failed: " + ex.Message); }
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
            if (File.Exists(lnkPath))
            {
                RejectLink(lnkPath);
                string oldTarget = (string)lnkType.InvokeMember("TargetPath", BindingFlags.GetProperty, null, lnk, null);
                string oldArgs = (string)lnkType.InvokeMember("Arguments", BindingFlags.GetProperty, null, lnk, null);
                if (!string.Equals(Path.GetFileName(oldTarget), "wscript.exe", StringComparison.OrdinalIgnoreCase) ||
                    !string.Equals(oldArgs.Trim('"'), vbsPath, StringComparison.OrdinalIgnoreCase)) return;
            }
            lnkType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, lnk, new object[] { Path.Combine(Environment.SystemDirectory, "wscript.exe") });
            lnkType.InvokeMember("Arguments", BindingFlags.SetProperty, null, lnk, new object[] { "\"" + vbsPath + "\"" });
            lnkType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, lnk,
                                 new object[] { Path.GetDirectoryName(vbsPath) });
            lnkType.InvokeMember("IconLocation", BindingFlags.SetProperty, null, lnk, new object[] { iconPath });
            lnkType.InvokeMember("Description", BindingFlags.SetProperty, null, lnk, new object[] { AppName });
            lnkType.InvokeMember("Save", BindingFlags.InvokeMethod, null, lnk, null);
        }

        // ------------------------------------------------------------ 卸载项（控制面板里能看到）
        // 登录后自动启动：写 HKCU 的 Run 项（目标用户自己可写，不需要管理员权限）。
        private const string RunPath = @"Software\Microsoft\Windows\CurrentVersion\Run";

        internal static bool AutoStartEnabled(string target)
        {
            using (RegistryKey k = Registry.CurrentUser.OpenSubKey(RunPath))
            {
                string value = k == null ? null : k.GetValue("KeepToolbox") as string;
                return value != null && value.EndsWith("\"" + Path.Combine(target, "启动.vbs") + "\"",
                                                      StringComparison.OrdinalIgnoreCase);
            }
        }

        private static void SetRunEntry(string target, bool enabled)
        {
            string wscript = Path.Combine(Environment.SystemDirectory, "wscript.exe");
            string vbs = Path.Combine(target, "启动.vbs");
            if (!enabled && !AutoStartEnabled(target)) return;
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(RunPath))
            {
                if (!enabled) k.DeleteValue("KeepToolbox", false);
                else k.SetValue("KeepToolbox", "\"" + wscript + "\" //B //Nologo \"" + vbs + "\"",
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
            sub.Text = "v" + Program.AppVersion + "  ·  本机运行，仅向 Keep 发送同步请求";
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
            chkStartup.Checked = Program.AutoStartEnabled(Program.TargetDir);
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
                try { if (Directory.Exists(probe)) Directory.Delete(probe, false); } catch { }
            }
        }

        private void OnInstall(object sender, EventArgs e)
        {
            // 校验用户填的目录
            string picked = (pathBox.Text ?? "").Trim().Trim('"');
            if (picked.Length == 0) picked = Program.TargetDir;
            try
            {
                picked = Program.ValidateTarget(picked);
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
                chkDesktop.Enabled = true;
                chkRun.Enabled = true;
                chkStartup.Enabled = true;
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
