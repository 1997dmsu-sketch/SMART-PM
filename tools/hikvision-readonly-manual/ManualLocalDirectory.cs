using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;

// A directory metadata lease, never a file reader or a network/device API.
// The Win32 primitives and handle-based identity/ACL checks deliberately follow
// hikvision-readonly-evidence/WindowsEvidence.cs. There is no delete or repair.
public static class SmartPmManualLocalDirectoryProtocolV1
{
    private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);

    public static int Run()
    {
        DirectoryLease lease = new DirectoryLease();
        Stream output = Console.OpenStandardOutput();
        try
        {
            using (BufferedStream input = new BufferedStream(Console.OpenStandardInput(), 1024))
            {
                Dictionary<string, string> command = Record.Parse(ReadLine(input));
                if (command.Count != 1 || !command.ContainsKey("baseDirectory")) throw new DirectoryFault("MANUAL_DIRECTORY_PROTOCOL");
                lease.Open(command["baseDirectory"]);
                Respond(output, "{\"ok\":true,\"state\":\"READY\"}");
                command = Record.Parse(ReadLine(input));
                if (command.Count != 1 || !command.ContainsKey("op") || command["op"] != "close") throw new DirectoryFault("MANUAL_DIRECTORY_PROTOCOL");
                // The Node caller sends EOF after receiving this acknowledgment.
                // All handles are disposed before ACK; nothing accesses the case
                // directory after Close(), including the finally block.
                string failure = lease.Close();
                if (failure != null) throw new DirectoryFault(failure);
                Respond(output, "{\"ok\":true,\"state\":\"closed\"}");
                if (input.ReadByte() != -1) throw new DirectoryFault("MANUAL_DIRECTORY_PROTOCOL");
                return 0;
            }
        }
        catch (Exception error)
        {
            lease.Remember(error);
            lease.Close();
            try { Respond(output, "{\"ok\":false,\"code\":\"" + lease.Failure + "\"}"); }
            catch { /* A broken private pipe cannot become success. */ }
            return 1;
        }
        finally { lease.Close(); }
    }

    private static string ReadLine(Stream input)
    {
        using (MemoryStream bytes = new MemoryStream())
        {
            while (true)
            {
                int value = input.ReadByte();
                if (value < 0 || bytes.Length >= 2048) throw new DirectoryFault("MANUAL_DIRECTORY_PROTOCOL");
                if (value == 10) return Utf8.GetString(bytes.ToArray());
                bytes.WriteByte((byte)value);
            }
        }
    }
    private static void Respond(Stream output, string text)
    {
        byte[] bytes = Encoding.ASCII.GetBytes(text + "\n");
        output.Write(bytes, 0, bytes.Length); output.Flush();
    }
    private sealed class DirectoryFault : Exception
    {
        internal readonly string Code;
        internal DirectoryFault(string code) : base("Manual local directory operation stopped.") { Code = code; }
    }

    // Only a flat string record is accepted; duplicate keys, nesting, getters,
    // arrays, numbers, null and unpaired Unicode surrogates reject.
    private sealed class Record
    {
        private readonly string text;
        private int position;
        private Record(string supplied) { text = supplied; }
        internal static Dictionary<string, string> Parse(string supplied)
        {
            Record parser = new Record(supplied);
            Dictionary<string, string> result = parser.ReadRecord();
            parser.Space();
            if (parser.position != supplied.Length) throw new DirectoryFault("MANUAL_DIRECTORY_PROTOCOL");
            return result;
        }
        private void Space() { while (position < text.Length && (text[position] == ' ' || text[position] == '\t' || text[position] == '\r')) position++; }
        private void Take(char expected)
        {
            Space();
            if (position >= text.Length || text[position++] != expected) throw new DirectoryFault("MANUAL_DIRECTORY_PROTOCOL");
        }
        private Dictionary<string, string> ReadRecord()
        {
            Dictionary<string, string> result = new Dictionary<string, string>(StringComparer.Ordinal);
            Take('{'); Space();
            if (position < text.Length && text[position] == '}') { position++; return result; }
            while (true)
            {
                string key = ReadString(); Take(':'); string value = ReadString();
                if (result.ContainsKey(key)) throw new DirectoryFault("MANUAL_DIRECTORY_PROTOCOL");
                result.Add(key, value); Space();
                if (position >= text.Length) throw new DirectoryFault("MANUAL_DIRECTORY_PROTOCOL");
                char next = text[position++];
                if (next == '}') return result;
                if (next != ',') throw new DirectoryFault("MANUAL_DIRECTORY_PROTOCOL");
            }
        }
        private string ReadString()
        {
            Take('"'); StringBuilder result = new StringBuilder();
            while (position < text.Length)
            {
                char value = text[position++];
                if (value == '"') { string parsed = result.ToString(); Utf8.GetByteCount(parsed); return parsed; }
                if (value < 0x20) throw new DirectoryFault("MANUAL_DIRECTORY_PROTOCOL");
                if (value != '\\') { result.Append(value); continue; }
                if (position >= text.Length) throw new DirectoryFault("MANUAL_DIRECTORY_PROTOCOL");
                char escaped = text[position++];
                if (escaped == '"' || escaped == '\\' || escaped == '/') result.Append(escaped);
                else if (escaped == 'b') result.Append('\b');
                else if (escaped == 'f') result.Append('\f');
                else if (escaped == 'n') result.Append('\n');
                else if (escaped == 'r') result.Append('\r');
                else if (escaped == 't') result.Append('\t');
                else if (escaped == 'u')
                {
                    if (position + 4 > text.Length) throw new DirectoryFault("MANUAL_DIRECTORY_PROTOCOL");
                    int code = 0;
                    for (int index = 0; index < 4; index++)
                    {
                        char digit = text[position++];
                        int hex = digit >= '0' && digit <= '9' ? digit - '0' : digit >= 'a' && digit <= 'f' ? digit - 'a' + 10 : digit >= 'A' && digit <= 'F' ? digit - 'A' + 10 : -1;
                        if (hex < 0) throw new DirectoryFault("MANUAL_DIRECTORY_PROTOCOL");
                        code = code * 16 + hex;
                    }
                    result.Append((char)code);
                }
                else throw new DirectoryFault("MANUAL_DIRECTORY_PROTOCOL");
            }
            throw new DirectoryFault("MANUAL_DIRECTORY_PROTOCOL");
        }
    }

    private sealed class Held
    {
        internal IntPtr Handle;
        internal Native.FileInformation Identity;
        internal bool Private;
    }
    private sealed class DirectoryLease
    {
        private readonly List<Held> held = new List<Held>();
        private IntPtr descriptor = IntPtr.Zero;
        private string user;
        private uint volumeSerial;
        private bool claimed, opened, closed;
        internal string Failure { get; private set; }

        internal void Remember(Exception error)
        {
            if (Failure != null) return;
            DirectoryFault failure = error as DirectoryFault;
            Failure = failure == null ? "MANUAL_DIRECTORY_IO" : failure.Code;
        }
        internal void Open(string supplied)
        {
            if (claimed || opened || closed || Failure != null) throw new DirectoryFault("MANUAL_DIRECTORY_STATE");
            claimed = true;
            string basePath = ValidatePath(supplied);
            string root = Path.GetPathRoot(basePath);
            // Check DRIVE_FIXED before any volume query or prefix handle open.
            // A mapped/remote drive must never reach GetVolumeInformationW.
            if (Native.GetDriveType(root) != 3) throw new DirectoryFault("MANUAL_DIRECTORY_FILE_SYSTEM");
            StringBuilder fileSystem = new StringBuilder(64);
            uint maximumComponent, flags;
            if (!Native.GetVolumeInformation(root, null, 0, out volumeSerial, out maximumComponent, out flags, fileSystem, fileSystem.Capacity)
                || !String.Equals(fileSystem.ToString(), "NTFS", StringComparison.OrdinalIgnoreCase)) throw new DirectoryFault("MANUAL_DIRECTORY_FILE_SYSTEM");
            Hold(root, false);
            string[] segments = basePath.Substring(root.Length).Split('\\');
            string current = root;
            for (int index = 0; index < segments.Length - 1; index++)
            {
                current = Path.Combine(current, segments[index]);
                // Each parent is locked against rename/delete before opening
                // its next child, and OPEN_REPARSE_POINT never follows it.
                Hold(current, false);
            }
            ValidateAll();
            using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
            {
                if (identity.User == null) throw new DirectoryFault("MANUAL_DIRECTORY_ACL");
                user = identity.User.Value;
            }
            // Unlike the older receiver's fixed file set (ACE flags None),
            // this outer directory uses OICI so new Node candidate artifacts
            // inherit access limited to the current user and SYSTEM.
            string sddl = "O:" + user + "D:P(A;OICI;FA;;;" + user + ")(A;OICI;FA;;;SY)";
            uint descriptorSize;
            if (!Native.ConvertStringSecurityDescriptorToSecurityDescriptor(sddl, 1, out descriptor, out descriptorSize)) throw new DirectoryFault("MANUAL_DIRECTORY_ACL");
            // FILE_CREATE relative to the locked final parent creates only a
            // new base and returns its handle atomically. There is no path
            // creation/reopen identity gap and no existing-object fallback.
            CreateBase(held[held.Count - 1], segments[segments.Length - 1]);
            ValidateAll(); opened = true;
        }
        private static string ValidatePath(string supplied)
        {
            if (String.IsNullOrEmpty(supplied) || supplied.Length < 4 || supplied.Length > 155
                || !String.Equals(supplied, supplied.Trim(), StringComparison.Ordinal)) throw new DirectoryFault("MANUAL_DIRECTORY_PATH");
            string path = supplied.Replace('/', '\\');
            if (!(path[0] >= 'A' && path[0] <= 'Z' || path[0] >= 'a' && path[0] <= 'z') || path[1] != ':' || path[2] != '\\') throw new DirectoryFault("MANUAL_DIRECTORY_PATH");
            for (int index = 0; index < path.Length; index++)
            {
                char value = path[index];
                if (value < 0x20 || value == 0x7f || value == '"' || value == '<' || value == '>' || value == '|' || value == '?' || value == '*' || value == ':' && index != 1) throw new DirectoryFault("MANUAL_DIRECTORY_PATH");
            }
            foreach (string part in path.Substring(3).Split('\\'))
            {
                if (part.Length == 0 || part == "." || part == ".." || part.EndsWith(".", StringComparison.Ordinal)
                    || part.EndsWith(" ", StringComparison.Ordinal) || Reserved(part)) throw new DirectoryFault("MANUAL_DIRECTORY_PATH");
            }
            string full = Path.GetFullPath(path);
            if (!String.Equals(full, path, StringComparison.OrdinalIgnoreCase)) throw new DirectoryFault("MANUAL_DIRECTORY_PATH");
            return full;
        }
        private static bool Reserved(string name)
        {
            string stem = name.Split('.')[0].ToUpperInvariant();
            return stem == "CON" || stem == "PRN" || stem == "AUX" || stem == "NUL" || stem == "CLOCK$" || stem == "CONIN$" || stem == "CONOUT$"
                || Regex.IsMatch(stem, "\\A(?:COM|LPT)[0-9\u00b9\u00b2\u00b3]\\z", RegexOptions.CultureInvariant);
        }
        private void CreateBase(Held parent, string name)
        {
            IntPtr text = IntPtr.Zero, unicode = IntPtr.Zero, handle = IntPtr.Zero;
            try
            {
                text = Marshal.StringToHGlobalUni(name);
                Native.UnicodeString value = new Native.UnicodeString
                {
                    Length = (ushort)(name.Length * 2), MaximumLength = (ushort)(name.Length * 2 + 2), Buffer = text
                };
                unicode = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(Native.UnicodeString)));
                Marshal.StructureToPtr(value, unicode, false);
                Native.ObjectAttributes attributes = new Native.ObjectAttributes
                {
                    Length = Marshal.SizeOf(typeof(Native.ObjectAttributes)), RootDirectory = parent.Handle,
                    ObjectName = unicode, Attributes = 0x40 | 0x1000, SecurityDescriptor = descriptor,
                    SecurityQualityOfService = IntPtr.Zero
                };
                Native.IoStatusBlock io;
                int status = Native.NtCreateFile(out handle,
                    Native.FileReadAttributes | Native.ReadControl | 0x100000U | 0x20U,
                    ref attributes, out io, IntPtr.Zero, 0x10U,
                    Native.ShareRead | Native.ShareWrite, 2, 0x20U | 0x1U, IntPtr.Zero, 0);
                if (status < 0)
                {
                    uint code = unchecked((uint)status);
                    throw new DirectoryFault(code == 0xc0000035U ? "MANUAL_DIRECTORY_EXISTS"
                        : code == 0xc000050bU ? "MANUAL_DIRECTORY_REPARSE" : "MANUAL_DIRECTORY_IO");
                }
                if (handle == IntPtr.Zero || handle == Native.Invalid || io.Information.ToUInt64() != 2)
                    throw new DirectoryFault("MANUAL_DIRECTORY_IDENTITY");
                Held item = new Held { Handle = handle, Private = true };
                held.Add(item); handle = IntPtr.Zero;
                if (!Native.GetFileInformationByHandle(item.Handle, out item.Identity)) throw new DirectoryFault("MANUAL_DIRECTORY_IDENTITY");
                Validate(item);
            }
            catch (Exception error) { Remember(error); throw; }
            finally
            {
                if (handle != IntPtr.Zero && handle != Native.Invalid && !Native.CloseHandle(handle))
                    Remember(new DirectoryFault("MANUAL_DIRECTORY_CLOSE"));
                if (unicode != IntPtr.Zero) Marshal.FreeHGlobal(unicode);
                if (text != IntPtr.Zero) Marshal.FreeHGlobal(text);
            }
        }
        private void Hold(string path, bool isPrivate)
        {
            IntPtr handle = Native.CreateFileExisting(path, Native.FileReadAttributes | Native.ReadControl,
                Native.ShareRead | Native.ShareWrite, IntPtr.Zero, 3, Native.BackupSemantics | Native.OpenReparsePoint, IntPtr.Zero);
            if (handle == Native.Invalid || handle == IntPtr.Zero) throw new DirectoryFault("MANUAL_DIRECTORY_IDENTITY");
            Held item = new Held { Handle = handle, Private = isPrivate };
            held.Add(item);
            if (!Native.GetFileInformationByHandle(handle, out item.Identity)) throw new DirectoryFault("MANUAL_DIRECTORY_IDENTITY");
            Validate(item);
        }
        private void Validate(Held item)
        {
            Native.FileInformation actual;
            if (item.Handle == IntPtr.Zero || !Native.GetFileInformationByHandle(item.Handle, out actual)) throw new DirectoryFault("MANUAL_DIRECTORY_IDENTITY");
            if ((actual.Attributes & 0x400) != 0) throw new DirectoryFault("MANUAL_DIRECTORY_REPARSE");
            if ((actual.Attributes & 0x10) == 0 || actual.VolumeSerialNumber != volumeSerial
                || actual.VolumeSerialNumber != item.Identity.VolumeSerialNumber || actual.FileIndexHigh != item.Identity.FileIndexHigh
                || actual.FileIndexLow != item.Identity.FileIndexLow) throw new DirectoryFault("MANUAL_DIRECTORY_IDENTITY");
            if (item.Private) ValidateAcl(item.Handle);
        }
        private void ValidateAll() { foreach (Held item in held) Validate(item); }
        private void ValidateAcl(IntPtr handle)
        {
            IntPtr owner, group, dacl, sacl, security;
            uint error = Native.GetSecurityInfo(handle, 1, 1 | 4, out owner, out group, out dacl, out sacl, out security);
            if (error != 0 || security == IntPtr.Zero) throw new DirectoryFault("MANUAL_DIRECTORY_ACL");
            try
            {
                uint length = Native.GetSecurityDescriptorLength(security);
                if (length == 0 || length > 65536) throw new DirectoryFault("MANUAL_DIRECTORY_ACL");
                byte[] bytes = new byte[(int)length]; Marshal.Copy(security, bytes, 0, bytes.Length);
                RawSecurityDescriptor parsed = new RawSecurityDescriptor(bytes, 0);
                if (parsed.Owner == null || parsed.Owner.Value != user || parsed.DiscretionaryAcl == null
                    || (parsed.ControlFlags & ControlFlags.DiscretionaryAclProtected) == 0
                    || (parsed.ControlFlags & ControlFlags.DiscretionaryAclPresent) == 0
                    || parsed.DiscretionaryAcl.Count != 2) throw new DirectoryFault("MANUAL_DIRECTORY_ACL");
                bool userSeen = false, systemSeen = false;
                foreach (GenericAce generic in parsed.DiscretionaryAcl)
                {
                    CommonAce ace = generic as CommonAce;
                    if (ace == null || ace.AceQualifier != AceQualifier.AccessAllowed || ace.AceFlags != (AceFlags.ObjectInherit | AceFlags.ContainerInherit)
                        || ace.AccessMask != 0x1f01ff || ace.IsCallback) throw new DirectoryFault("MANUAL_DIRECTORY_ACL");
                    if (ace.SecurityIdentifier.Value == user && !userSeen) userSeen = true;
                    else if (ace.SecurityIdentifier.Value == "S-1-5-18" && !systemSeen) systemSeen = true;
                    else throw new DirectoryFault("MANUAL_DIRECTORY_ACL");
                }
                if (!userSeen || !systemSeen) throw new DirectoryFault("MANUAL_DIRECTORY_ACL");
            }
            finally { if (Native.LocalFree(security) != IntPtr.Zero) Remember(new DirectoryFault("MANUAL_DIRECTORY_CLOSE")); }
            if (Failure != null) throw new DirectoryFault(Failure);
        }
        internal string Close()
        {
            if (closed) return Failure;
            try { if (opened) ValidateAll(); }
            catch (Exception error) { Remember(error); }
            finally
            {
                for (int index = held.Count - 1; index >= 0; index--)
                {
                    Held item = held[index];
                    if (item.Handle != IntPtr.Zero)
                    {
                        if (!Native.CloseHandle(item.Handle)) Remember(new DirectoryFault("MANUAL_DIRECTORY_CLOSE"));
                        item.Handle = IntPtr.Zero;
                    }
                }
                if (descriptor != IntPtr.Zero)
                {
                    if (Native.LocalFree(descriptor) != IntPtr.Zero) Remember(new DirectoryFault("MANUAL_DIRECTORY_CLOSE"));
                    descriptor = IntPtr.Zero;
                }
                user = null;
                closed = true;
            }
            return Failure;
        }
    }

    private static class Native
    {
        internal static readonly IntPtr Invalid = new IntPtr(-1);
        internal const uint FileReadAttributes = 0x80, ReadControl = 0x20000;
        internal const uint ShareRead = 1, ShareWrite = 2, BackupSemantics = 0x02000000, OpenReparsePoint = 0x00200000;
        [StructLayout(LayoutKind.Sequential)] internal struct UnicodeString { internal ushort Length, MaximumLength; internal IntPtr Buffer; }
        [StructLayout(LayoutKind.Sequential)] internal struct ObjectAttributes
        {
            internal int Length; internal IntPtr RootDirectory, ObjectName; internal uint Attributes;
            internal IntPtr SecurityDescriptor, SecurityQualityOfService;
        }
        [StructLayout(LayoutKind.Sequential)] internal struct IoStatusBlock { internal IntPtr Status; internal UIntPtr Information; }
        [StructLayout(LayoutKind.Sequential)] internal struct FileTime { internal uint Low, High; }
        [StructLayout(LayoutKind.Sequential)] internal struct FileInformation
        {
            internal uint Attributes; internal FileTime CreationTime, LastAccessTime, LastWriteTime;
            internal uint VolumeSerialNumber, FileSizeHigh, FileSizeLow, NumberOfLinks, FileIndexHigh, FileIndexLow;
        }
        [DllImport("ntdll.dll", ExactSpelling = true)] internal static extern int NtCreateFile(out IntPtr handle, uint desiredAccess, ref ObjectAttributes attributes, out IoStatusBlock ioStatus,
            IntPtr allocationSize, uint fileAttributes, uint shareAccess, uint disposition, uint options, IntPtr eaBuffer, uint eaLength);
        [DllImport("kernel32.dll", EntryPoint = "CreateFileW", CharSet = CharSet.Unicode, SetLastError = true)] internal static extern IntPtr CreateFileExisting(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
        [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool GetFileInformationByHandle(IntPtr handle, out FileInformation information);
        [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll", EntryPoint = "GetDriveTypeW", CharSet = CharSet.Unicode)] internal static extern uint GetDriveType(string root);
        [DllImport("kernel32.dll", EntryPoint = "GetVolumeInformationW", CharSet = CharSet.Unicode, SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool GetVolumeInformation(string root, StringBuilder volumeName, int volumeNameSize, out uint serial, out uint maximumComponentLength, out uint flags, StringBuilder fileSystem, int fileSystemSize);
        [DllImport("advapi32.dll", EntryPoint = "ConvertStringSecurityDescriptorToSecurityDescriptorW", CharSet = CharSet.Unicode, SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string text, uint revision, out IntPtr descriptor, out uint size);
        [DllImport("advapi32.dll", SetLastError = true)] internal static extern uint GetSecurityInfo(IntPtr handle, uint type, uint information, out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr descriptor);
        [DllImport("advapi32.dll", SetLastError = true)] internal static extern uint GetSecurityDescriptorLength(IntPtr descriptor);
        [DllImport("kernel32.dll")] internal static extern IntPtr LocalFree(IntPtr pointer);
    }
}
