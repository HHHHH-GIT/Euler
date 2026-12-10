using System;
using System.IO;
using System.IO.Compression;
using System.Text;
using System.Threading;

namespace PiDesktopSetup
{
    internal sealed class PayloadDescriptor
    {
        public string ExePath { get; set; }
        public long PayloadOffset { get; set; }
        public long PayloadLength { get; set; }
        public string AppVersion { get; set; }
        public string PiVersion { get; set; }
    }

    internal sealed class BoundedReadStream : Stream
    {
        private readonly Stream _inner;
        private readonly long _origin;
        private readonly long _length;
        private long _cursor;

        public BoundedReadStream(Stream inner, long origin, long length)
        {
            _inner = inner;
            _origin = origin;
            _length = length;
            _cursor = 0;
            _inner.Seek(_origin, SeekOrigin.Begin);
        }

        public override bool CanRead { get { return true; } }
        public override bool CanSeek { get { return true; } }
        public override bool CanWrite { get { return false; } }
        public override long Length { get { return _length; } }

        public override long Position
        {
            get { return _cursor; }
            set { Seek(value, SeekOrigin.Begin); }
        }

        public override int Read(byte[] buffer, int offset, int count)
        {
            long remaining = _length - _cursor;
            if (remaining <= 0) return 0;
            int toRead = (int)Math.Min(count, remaining);
            _inner.Seek(_origin + _cursor, SeekOrigin.Begin);
            int read = _inner.Read(buffer, offset, toRead);
            _cursor += read;
            return read;
        }

        public override long Seek(long offset, SeekOrigin origin)
        {
            long next;
            if (origin == SeekOrigin.Begin) next = offset;
            else if (origin == SeekOrigin.Current) next = _cursor + offset;
            else next = _length + offset;

            if (next < 0 || next > _length)
                throw new ArgumentOutOfRangeException("offset");

            _cursor = next;
            _inner.Seek(_origin + _cursor, SeekOrigin.Begin);
            return _cursor;
        }

        public override void Flush() { }
        public override void SetLength(long value) { throw new NotSupportedException(); }
        public override void Write(byte[] buffer, int offset, int count) { throw new NotSupportedException(); }
    }

    internal static class PayloadReader
    {
        // Footer layout (64 bytes at EOF):
        // [0..7]   ASCII magic "PISETUP1"
        // [8..15]  Int64 LE payloadOffset
        // [16..23] Int64 LE payloadLength
        // [24..43] UTF-8 appVersion (zero-padded, 20 bytes)
        // [44..63] UTF-8 piVersion  (zero-padded, 20 bytes)
        private const int FooterBytes = 64;
        private const string Magic = "PISETUP1";

        public static PayloadDescriptor Inspect(string exePath)
        {
            if (string.IsNullOrEmpty(exePath) || !File.Exists(exePath))
                return null;

            using (var fs = new FileStream(exePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            {
                if (fs.Length < FooterBytes)
                    return null;

                fs.Seek(fs.Length - FooterBytes, SeekOrigin.Begin);
                var footer = new byte[FooterBytes];
                int got = fs.Read(footer, 0, FooterBytes);
                if (got != FooterBytes)
                    return null;

                string tag = Encoding.ASCII.GetString(footer, 0, 8);
                if (!string.Equals(tag, Magic, StringComparison.Ordinal))
                    return null;

                long offset = BitConverter.ToInt64(footer, 8);
                long length = BitConverter.ToInt64(footer, 16);
                if (offset <= 0 || length <= 0 || offset + length + FooterBytes != fs.Length)
                    return null;

                string appVer = Encoding.UTF8.GetString(footer, 24, 20).TrimEnd('\0').Trim();
                string piVer = Encoding.UTF8.GetString(footer, 44, 20).TrimEnd('\0').Trim();

                return new PayloadDescriptor
                {
                    ExePath = exePath,
                    PayloadOffset = offset,
                    PayloadLength = length,
                    AppVersion = string.IsNullOrEmpty(appVer) ? "0.1.0" : appVer,
                    PiVersion = string.IsNullOrEmpty(piVer) ? "1.9.0" : piVer
                };
            }
        }

        public static void ExtractToDirectory(
            PayloadDescriptor descriptor,
            string targetDir,
            CancellationToken cancel,
            Action<int, int, string> onProgress)
        {
            string fullRoot = Path.GetFullPath(targetDir).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)
                + Path.DirectorySeparatorChar;
            Directory.CreateDirectory(targetDir);

            using (var fs = new FileStream(descriptor.ExePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            using (var sub = new BoundedReadStream(fs, descriptor.PayloadOffset, descriptor.PayloadLength))
            using (var zip = new ZipArchive(sub, ZipArchiveMode.Read, true))
            {
                int total = zip.Entries.Count;
                int index = 0;

                foreach (var entry in zip.Entries)
                {
                    cancel.ThrowIfCancellationRequested();
                    index++;

                    string normalizedRel = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                    if (string.IsNullOrWhiteSpace(normalizedRel))
                        continue;

                    string destination = Path.GetFullPath(Path.Combine(targetDir, normalizedRel));
                    if (!destination.StartsWith(fullRoot, StringComparison.OrdinalIgnoreCase))
                        throw new InvalidOperationException("Archive entry escapes target folder: " + entry.FullName);

                    if (entry.FullName.EndsWith("/", StringComparison.Ordinal) || string.IsNullOrEmpty(entry.Name))
                    {
                        Directory.CreateDirectory(destination);
                    }
                    else
                    {
                        string parent = Path.GetDirectoryName(destination);
                        if (!string.IsNullOrEmpty(parent))
                            Directory.CreateDirectory(parent);

                        using (var src = entry.Open())
                        using (var dst = new FileStream(destination, FileMode.Create, FileAccess.Write, FileShare.None, 65536))
                        {
                            src.CopyTo(dst, 65536);
                        }

                        if (entry.LastWriteTime.Year >= 1980 && entry.LastWriteTime.Year <= 2099)
                        {
                            try { File.SetLastWriteTime(destination, entry.LastWriteTime.LocalDateTime); }
                            catch { /* ignore timestamp error */ }
                        }
                    }

                    if (index == 1 || index == total || (index % 12) == 0)
                    {
                        if (onProgress != null)
                            onProgress(index, total, entry.FullName);
                    }
                }
            }
        }

        public static void WriteUninstallerStub(PayloadDescriptor descriptor, string uninstallExePath)
        {
            using (var src = new FileStream(descriptor.ExePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            using (var dst = new FileStream(uninstallExePath, FileMode.Create, FileAccess.Write, FileShare.None, 65536))
            {
                var buf = new byte[65536];
                long left = descriptor.PayloadOffset;
                while (left > 0)
                {
                    int n = src.Read(buf, 0, (int)Math.Min(buf.Length, left));
                    if (n <= 0) break;
                    dst.Write(buf, 0, n);
                    left -= n;
                }
            }
        }
    }
}
