// Isolated browser window on the system's WebView2 engine. Further browser commands arrive on stdin.
using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

static class Program
{
    [STAThread]
    static void Main(string[] args)
    {
        Application.EnableVisualStyles();
        Application.Run(new BrowserForm(args.Length > 0 ? args[0] : "", args.Length > 1 ? args[1] : ""));
    }
}

static class BrowserFilter
{
    const string Library = "nerdflix_browser_filter.dll";

    [DllImport(Library, CharSet = CharSet.Unicode, ExactSpelling = true, CallingConvention = CallingConvention.Cdecl)]
    static extern uint nf_browser_load_hosts(string path, uint length);

    [DllImport(Library, CharSet = CharSet.Unicode, ExactSpelling = true, CallingConvention = CallingConvention.Cdecl)]
    static extern int nf_browser_navigation(string url, uint length, string page, uint pageLength, int shield, int redirect);

    [DllImport(Library, CharSet = CharSet.Unicode, ExactSpelling = true, CallingConvention = CallingConvention.Cdecl)]
    static extern int nf_browser_resource(string url, uint length, int mainFrame);

    public static void Load(string path) => nf_browser_load_hosts(path, (uint)path.Length);
    public static bool Allowed(string url, string page, bool shield, bool redirect) =>
        nf_browser_navigation(url, (uint)url.Length, page, (uint)(page?.Length ?? 0), shield ? 1 : 0, redirect ? 1 : 0) != 0;
    public static bool Blocked(string url, bool mainFrame) =>
        nf_browser_resource(url, (uint)url.Length, mainFrame ? 1 : 0) != 0;
}

class BrowserForm : Form
{
    readonly WebView2 web = new WebView2 { Dock = DockStyle.Fill };
    readonly TextBox url = new TextBox { Dock = DockStyle.Fill, BorderStyle = BorderStyle.FixedSingle, Font = new Font("Segoe UI", 10.5f) };
    readonly Button back = Btn("←"), fwd = Btn("→"), reload = Btn("⟳"), ads = Btn("Shield on");
    bool adsOn = true;
    readonly string hostsFile;
    readonly string start;
    static readonly Color Bar = Color.FromArgb(8, 11, 16), Btn1 = Color.FromArgb(27, 32, 41), Fg = Color.FromArgb(250, 251, 253);

    static Button Btn(string t) => new Button { Text = t, Dock = DockStyle.Left, Width = 40, FlatStyle = FlatStyle.Flat, BackColor = Btn1, ForeColor = Fg, Font = new Font("Segoe UI", 10f), Margin = new Padding(0), TabStop = true };

    public BrowserForm(string hostsFile, string startUrl)
    {
        this.hostsFile = hostsFile;
        start = startUrl;
        Text = "Nerdflix Browser"; Size = new Size(1280, 800); BackColor = Bar;
        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
        back.AccessibleName = "Back"; fwd.AccessibleName = "Forward"; reload.AccessibleName = "Reload";
        url.AccessibleName = "Address or search";
        foreach (var control in new[] { back, fwd, reload, ads }) control.FlatAppearance.BorderSize = 0;
        ads.Dock = DockStyle.Right; ads.Width = 90; ads.BackColor = Color.FromArgb(31, 111, 67);
        url.BackColor = Color.FromArgb(16, 21, 28); url.ForeColor = Fg;
        var bar = new Panel { Dock = DockStyle.Top, Height = 50, Padding = new Padding(8, 8, 8, 8), BackColor = Bar };
        var mid = new Panel { Dock = DockStyle.Fill, Padding = new Padding(6, 3, 6, 0) };
        mid.Controls.Add(url);
        bar.Controls.Add(mid); bar.Controls.Add(ads); bar.Controls.Add(reload); bar.Controls.Add(fwd); bar.Controls.Add(back);
        Controls.Add(web); Controls.Add(bar);
        back.Click += (s, e) => { if (web.CanGoBack) web.GoBack(); };
        fwd.Click += (s, e) => { if (web.CanGoForward) web.GoForward(); };
        reload.Click += (s, e) => web.Reload();
        ads.Click += (s, e) => { adsOn = !adsOn; Sync(); web.Reload(); };
        url.KeyDown += (s, e) => { if (e.KeyCode == Keys.Enter) { Go(url.Text); e.SuppressKeyPress = true; } };
        url.Enter += (s, e) => BeginInvoke((Action)(() => url.SelectAll()));
        Load += async (s, e) => {
            try { await Init(); }
            catch (Exception error) { Console.Error.WriteLine(error.Message); Close(); }
        };
    }

    void Sync() { ads.Text = adsOn ? "Shield on" : "Shield off"; ads.BackColor = adsOn ? Color.FromArgb(31, 111, 67) : Btn1; }

    async System.Threading.Tasks.Task Init()
    {
        BrowserFilter.Load(hostsFile);
        var data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Nerdflix", "webview2");
        var env = await CoreWebView2Environment.CreateAsync(null, data);
        await web.EnsureCoreWebView2Async(env);
        var c = web.CoreWebView2;
        c.Settings.AreDefaultContextMenusEnabled = true; c.Settings.IsStatusBarEnabled = false;
        c.Settings.AreHostObjectsAllowed = false;
        c.Settings.IsWebMessageEnabled = false;
        string previous = null;
        c.AddWebResourceRequestedFilter("http*://*", CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All);
        c.WebResourceRequested += (s, e) => {
            if (!adsOn) return;
            var address = e.Request.Uri;
            var mainFrame = e.ResourceContext == CoreWebView2WebResourceContext.Document && address == previous;
            if (BrowserFilter.Blocked(address, mainFrame))
                e.Response = c.Environment.CreateWebResourceResponse(null, 403, "Blocked", "Content-Type: text/plain");
        };
        c.NewWindowRequested += (s, e) => e.Handled = true; // no pop-ups
        c.LaunchingExternalUriScheme += (s, e) => e.Cancel = true;
        c.NavigationStarting += (s, e) => {
            if (e.Uri == "about:blank") return;
            if (BrowserFilter.Allowed(e.Uri, previous, adsOn, e.IsRedirected)) previous = e.Uri;
            else e.Cancel = true;
        };
        c.PermissionRequested += (s, e) => { if (e.PermissionKind != CoreWebView2PermissionKind.Notifications && e.PermissionKind != CoreWebView2PermissionKind.Geolocation && e.PermissionKind != CoreWebView2PermissionKind.Microphone && e.PermissionKind != CoreWebView2PermissionKind.Camera) return; e.State = CoreWebView2PermissionState.Deny; };
        c.SourceChanged += (s, e) => { if (!url.Focused) url.Text = c.Source; };
        c.HistoryChanged += (s, e) => { back.Enabled = web.CanGoBack; fwd.Enabled = web.CanGoForward; };
        c.DocumentTitleChanged += (s, e) => Text = c.DocumentTitle + " | Nerdflix Browser";
        c.ContainsFullScreenElementChanged += (s, e) => { if (c.ContainsFullScreenElement) { FormBorderStyle = FormBorderStyle.None; WindowState = FormWindowState.Maximized; } else { FormBorderStyle = FormBorderStyle.Sizable; WindowState = FormWindowState.Normal; } };
        Go(string.IsNullOrEmpty(start) ? "https://duckduckgo.com/" : start);
        Console.WriteLine("ready");
        new Thread(() => {
            string command;
            while ((command = Console.In.ReadLine()) != null) {
                var next = command;
                try {
                    BeginInvoke((Action)(() => {
                        if (next == "!reload-hosts") BrowserFilter.Load(hostsFile);
                        else { Go(next); Activate(); }
                    }));
                } catch (InvalidOperationException) { break; }
            }
        }) { IsBackground = true }.Start();
    }

    void Go(string t)
    {
        t = (t ?? "").Trim(); if (t.Length == 0 || t.Length > 2000 || web.CoreWebView2 == null) return;
        web.CoreWebView2.Navigate(Regex.IsMatch(t, @"^[a-z]+://", RegexOptions.IgnoreCase) ? t
            : Regex.IsMatch(t, @"^[^\s/]+\.[a-z]{2,}(/\S*)?$", RegexOptions.IgnoreCase) ? "https://" + t
            : "https://duckduckgo.com/?q=" + Uri.EscapeDataString(t));
    }
}
