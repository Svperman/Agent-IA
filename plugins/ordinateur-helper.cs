// Petit programme Windows utilisé par le plug-in « Contrôle de l'ordinateur ».
// Il est compilé une seule fois avec le compilateur C# fourni par Windows (csc.exe).
// On évite ainsi les scripts PowerShell, que l'antivirus (AMSI) bloque souvent
// parce que « capture d'écran + clics simulés » ressemble à un logiciel espion.
//
// Usage :
//   agent-ordinateur capture <largeurMax>        -> JSON (image JPEG en base64)
//   agent-ordinateur click <x> <y> <gauche|droit> <nombre>
//   agent-ordinateur drag <x1> <y1> <x2> <y2> <etapes>
//   agent-ordinateur scroll <x> <y> <delta>
//   agent-ordinateur type      (texte lu sur l'entrée standard, UTF-8)
//   agent-ordinateur keys      (touches SendKeys lues sur l'entrée standard)
//   agent-ordinateur open      (cible lue sur l'entrée standard)
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

static class AgentOrdinateur
{
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern void mouse_event(uint flags, uint dx, uint dy, int data, UIntPtr extra);

    const uint LEFTDOWN = 0x02, LEFTUP = 0x04, RIGHTDOWN = 0x08, RIGHTUP = 0x10, WHEEL = 0x800;

    [STAThread]
    static int Main(string[] args)
    {
        try
        {
            SetProcessDPIAware();
            if (args.Length == 0) throw new ArgumentException("Commande manquante.");
            switch (args[0])
            {
                case "capture": Capture(args.Length > 1 ? int.Parse(args[1]) : 1366); break;
                case "click": Click(I(args[1]), I(args[2]), args[3] == "droit", I(args[4])); break;
                case "drag": Drag(I(args[1]), I(args[2]), I(args[3]), I(args[4]), I(args[5])); break;
                case "scroll": SetCursorPos(I(args[1]), I(args[2])); Thread.Sleep(30); mouse_event(WHEEL, 0, 0, I(args[3]), UIntPtr.Zero); break;
                case "type":
                case "keys": SendKeys.SendWait(ReadStdin()); break;
                case "open": Process.Start(new ProcessStartInfo(ReadStdin().Trim()) { UseShellExecute = true }); break;
                default: throw new ArgumentException("Commande inconnue : " + args[0]);
            }
            return 0;
        }
        catch (Exception e)
        {
            Console.Error.WriteLine(e.Message);
            return 1;
        }
    }

    static int I(string s) { return int.Parse(s, System.Globalization.CultureInfo.InvariantCulture); }

    static string ReadStdin()
    {
        using (var reader = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false)))
            return reader.ReadToEnd();
    }

    static void Capture(int maxWidth)
    {
        Rectangle screen = Screen.PrimaryScreen.Bounds;
        using (var full = new Bitmap(screen.Width, screen.Height))
        {
            using (var g = Graphics.FromImage(full))
                g.CopyFromScreen(screen.Left, screen.Top, 0, 0, full.Size);

            double scale = Math.Max(1.0, screen.Width / (double)maxWidth);
            int w = (int)(screen.Width / scale), h = (int)(screen.Height / scale);
            using (var small = new Bitmap(w, h))
            {
                using (var g = Graphics.FromImage(small))
                {
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.DrawImage(full, 0, 0, w, h);
                }
                ImageCodecInfo jpeg = null;
                foreach (var codec in ImageCodecInfo.GetImageEncoders())
                    if (codec.MimeType == "image/jpeg") jpeg = codec;
                var p = new EncoderParameters(1);
                p.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 70L);
                using (var ms = new MemoryStream())
                {
                    small.Save(ms, jpeg, p);
                    Point cursor = Cursor.Position;
                    var inv = System.Globalization.CultureInfo.InvariantCulture;
                    Console.Out.Write("{\"left\":" + screen.Left + ",\"top\":" + screen.Top +
                        ",\"width\":" + screen.Width + ",\"height\":" + screen.Height +
                        ",\"imageWidth\":" + w + ",\"imageHeight\":" + h +
                        ",\"scale\":" + scale.ToString("R", inv) +
                        ",\"cursorX\":" + cursor.X + ",\"cursorY\":" + cursor.Y +
                        ",\"data\":\"" + Convert.ToBase64String(ms.ToArray()) + "\"}");
                }
            }
        }
    }

    static void Click(int x, int y, bool right, int times)
    {
        SetCursorPos(x, y);
        Thread.Sleep(60);
        uint down = right ? RIGHTDOWN : LEFTDOWN, up = right ? RIGHTUP : LEFTUP;
        for (int i = 0; i < Math.Max(1, times); i++)
        {
            mouse_event(down, 0, 0, 0, UIntPtr.Zero);
            mouse_event(up, 0, 0, 0, UIntPtr.Zero);
            Thread.Sleep(80);
        }
    }

    static void Drag(int x1, int y1, int x2, int y2, int steps)
    {
        SetCursorPos(x1, y1);
        Thread.Sleep(100);
        mouse_event(LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
        try
        {
            for (int i = 1; i <= steps; i++)
            {
                SetCursorPos(x1 + (x2 - x1) * i / steps, y1 + (y2 - y1) * i / steps);
                Thread.Sleep(25);
            }
        }
        finally { mouse_event(LEFTUP, 0, 0, 0, UIntPtr.Zero); }
    }
}
