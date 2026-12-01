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
            string target = TargetDir;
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
                        if (string.IsNullOrEmpty(e.Name))
                        {
                            Directory.CreateDirectory(dst);
                        }
                        else
                        {
                            string dir = Path.GetDirectoryName(dst);
                            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                            e.ExtractToFile(dst, true);
                        }
                        i++;
                        if (report != null) report(i * 100 / Math.Max(total, 1), "正在解压  " + i + " / " + total);
                    }
                }
            }

            string dataDir = Path.Combine(target, "data");
            Directory.CreateDirectory(dataDir);

            if (Environment.GetEnvironmentVariable("KEEP_TOOLBOX_NO_SHORTCUTS") != "1")
            {
                // 快捷方式建失败（比如组策略限制）不算致命，安装本身已经完成了
                try { CreateShortcuts(target); } catch { }
            }
            WriteUninstallEntry(target);
        }

        internal static void Launch()
        {
            string vbs = Path.Combine(TargetDir, "启动.vbs");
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
                    "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*keep_tool.py*' -and $_.ExecutablePath -like '*" +
                    pat + "*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }\"";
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
            }
            catch { /* 没权限写注册表也不影响使用 */ }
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

        public SetupForm()
        {
            Text = "Keep 工具箱 安装程序";
            ClientSize = new Size(470, 268);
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
            where.Text = "安装到：" + Program.TargetDir;
            where.ForeColor = Color.FromArgb(90, 98, 112);
            where.AutoEllipsis = true;
            where.Size = new Size(420, 18);
            where.Location = new Point(26, 88);
            Controls.Add(where);

            chkDesktop = new CheckBox();
            chkDesktop.Text = "在桌面创建快捷方式";
            chkDesktop.Checked = true;
            chkDesktop.AutoSize = true;
            chkDesktop.Location = new Point(26, 118);
            Controls.Add(chkDesktop);

            chkRun = new CheckBox();
            chkRun.Text = "安装完成后立即启动";
            chkRun.Checked = true;
            chkRun.AutoSize = true;
            chkRun.Location = new Point(26, 142);
            Controls.Add(chkRun);

            bar = new ProgressBar();
            bar.Location = new Point(26, 176);
            bar.Size = new Size(418, 12);
            bar.Visible = false;
            Controls.Add(bar);

            status = new Label();
            status.Text = "点「安装」开始。整个过程中不会联网。";
            status.ForeColor = Color.FromArgb(110, 118, 132);
            status.AutoEllipsis = true;
            status.Size = new Size(418, 18);
            status.Location = new Point(26, 194);
            Controls.Add(status);

            go = new Button();
            go.Text = "安装";
            go.Size = new Size(92, 32);
            go.Location = new Point(260, 220);
            go.Click += OnInstall;
            Controls.Add(go);

            cancel = new Button();
            cancel.Text = "取消";
            cancel.Size = new Size(92, 32);
            cancel.Location = new Point(360, 220);
            cancel.Click += delegate { Close(); };
            Controls.Add(cancel);
        }

        private void OnInstall(object sender, EventArgs e)
        {
            go.Enabled = false;
            cancel.Enabled = false;
            chkDesktop.Enabled = false;
            chkRun.Enabled = false;
            bar.Visible = true;
            bar.Style = ProgressBarStyle.Continuous;

            string saved = Environment.GetEnvironmentVariable("KEEP_TOOLBOX_NO_SHORTCUTS");
            if (!chkDesktop.Checked) Environment.SetEnvironmentVariable("KEEP_TOOLBOX_NO_SHORTCUTS", "1");

            bool ok = false;
            try
            {
                Program.Install(delegate(int pct, string msg)
                {
                    bar.Value = Math.Min(100, Math.Max(0, pct));
                    status.Text = msg;
                    Application.DoEvents();
                });
                ok = true;
            }
            catch (Exception ex)
            {
                status.Text = "安装失败：" + ex.Message;
                MessageBox.Show(this, "安装失败：\r\n\r\n" + ex.Message, "Keep 工具箱",
                                MessageBoxButtons.OK, MessageBoxIcon.Error);
                go.Enabled = true;
                cancel.Enabled = true;
                bar.Visible = false;
            }
            finally
            {
                Environment.SetEnvironmentVariable("KEEP_TOOLBOX_NO_SHORTCUTS", saved);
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
                            "安装完成。\r\n\r\n" + (run
                                ? "浏览器马上会打开工具箱页面。桌面和开始菜单里都有「Keep 工具箱」。"
                                : "桌面和开始菜单里都有「Keep 工具箱」，双击即可使用。"),
                            "Keep 工具箱", MessageBoxButtons.OK, MessageBoxIcon.Information);
            Close();
        }
    }
}
