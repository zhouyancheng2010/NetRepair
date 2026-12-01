using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Threading;
using System.Windows.Forms;

internal static class TrayStub
{
    [STAThread]
    private static void Main()
    {
        try
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            string dir = AppDomain.CurrentDomain.BaseDirectory;
            string exe = Path.Combine(dir, "安全卫士.exe");

            var menu = new ContextMenuStrip();
            menu.Items.Add("打开主界面", null, delegate { Launch(exe); });
            menu.Items.Add("立即检测网络", null, delegate { Launch(exe, "network"); });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("退出托盘", null, delegate { Application.Exit(); });

            var icon = new NotifyIcon();
            icon.Icon = LoadIcon(dir);
            icon.Text = "安全卫士";
            icon.ContextMenuStrip = menu;
            icon.Visible = true;
            icon.DoubleClick += delegate { Launch(exe); };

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
            icon.Visible = false;
            icon.Dispose();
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
