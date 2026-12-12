using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Threading;
using System.Windows.Forms;

internal static class TrayStub
{
    private static NotifyIcon _icon;
    private static string _logFile;

    [STAThread]
    private static void Main()
    {
        try
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            string dir = AppDomain.CurrentDomain.BaseDirectory;
            string exe = Path.Combine(dir, "安全卫士.exe");
            string logDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "safe-center");
            try { Directory.CreateDirectory(logDir); } catch { logDir = dir; }
            _logFile = Path.Combine(logDir, "tray.log");

            var menu = new ContextMenuStrip();
            menu.Items.Add("打开主界面", null, delegate { Launch(exe); });
            menu.Items.Add("立即检测网络", null, delegate { Launch(exe, "network"); });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("退出托盘", null, delegate { Application.Exit(); });

            _icon = new NotifyIcon();
            _icon.Icon = LoadIcon(dir);
            _icon.Text = "安全卫士";
            _icon.ContextMenuStrip = menu;
            _icon.Visible = true;
            _icon.DoubleClick += delegate { Launch(exe); };
            try { _icon.BalloonTipTitle = "安全卫士已启动"; _icon.BalloonTipText = "已在后台运行，双击托盘图标打开"; _icon.ShowBalloonTip(4000); } catch { }
            Log("start (boot/autostart)");

            // 主程序运行时隐藏本托盘（避免双图标）；主程序退出后托盘一起退出
            var watch = new Thread(delegate ()
            {
                bool everRan = false;
                while (true)
                {
                    try
                    {
                        bool running = Process.GetProcessesByName("安全卫士").Length > 0;
                        if (running)
                        {
                            if (_icon.Visible) { _icon.Visible = false; Log("hide (app running)"); }
                            everRan = true;
                        }
                        else
                        {
                            if (everRan)
                            {
                                Log("app exited -> tray quits");
                                _icon.Visible = false;
                                Application.Exit();
                                return;
                            }
                            if (!_icon.Visible) { _icon.Visible = true; Log("show"); }
                        }
                    }
                    catch { }
                    Thread.Sleep(1000);
                }
            });
            watch.IsBackground = true;
            watch.Start();

            // 勾选“开机后自动打开主界面”时存在该标记文件
            string marker = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
                @"safe-center\autostart-open.on");
            if (File.Exists(marker))
            {
                var th = new Thread(delegate ()
                {
                    Thread.Sleep(4000);
                    Launch(exe);
                });
                th.IsBackground = true;
                th.Start();
            }

            Application.Run();
            _icon.Visible = false;
            _icon.Dispose();
        }
        catch (Exception ex)
        {
            try
            {
                File.AppendAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "tray-error.log"),
                    DateTime.Now.ToString("s") + " " + ex + Environment.NewLine);
            }
            catch { }
        }
    }

    private static void Log(string msg)
    {
        try { File.AppendAllText(_logFile, DateTime.Now.ToString("HH:mm:ss") + " " + msg + Environment.NewLine); }
        catch { }
    }

    private static Icon LoadIcon(string dir)
    {
        foreach (var name in new[] { "icon.ico", "uninstallerIcon.ico" })
        {
            try
            {
                var p = Path.Combine(dir, name);
                if (File.Exists(p)) return new Icon(p);
            }
            catch { }
        }
        return SystemIcons.Application;
    }

    private static void Launch(string exe, string view = null)
    {
        try
        {
            if (!File.Exists(exe)) return;
            var psi = new ProcessStartInfo(exe);
            if (!string.IsNullOrEmpty(view)) psi.Arguments = "--view=" + view;
            psi.UseShellExecute = true;
            psi.WorkingDirectory = Path.GetDirectoryName(exe);
            Process.Start(psi);
        }
        catch { }
    }
}
