using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Web.Script.Serialization;
using Microsoft.Win32;

internal static class SyncFolders
{
    private const string User = @"HKEY_CURRENT_USER\Software\";
    private const string Machine = @"HKEY_LOCAL_MACHINE\Software\";

    internal static Dictionary<string, string[]> Find()
    {
        return Find(Environment.GetEnvironmentVariable, ReadSetting, GoogleVolumes);
    }

    // Only local app settings and directory metadata are needed. Keep roots in the native host.
    internal static Dictionary<string, string[]> Find(Func<string, string> environment,
        Func<string, string, string> setting, Func<IEnumerable<string>> googleVolumes)
    {
        var result = new Dictionary<string, string[]>(StringComparer.Ordinal);
        string local = LocalPath(environment("LOCALAPPDATA"));
        string roaming = LocalPath(environment("APPDATA"));
        string profile = LocalPath(environment("USERPROFILE"));
        var programs = new[] { LocalPath(environment("ProgramFiles")), LocalPath(environment("ProgramFiles(x86)")) };

        if (Directory.Exists(Under(local, @"Google\DriveFS"))) {
            var keys = new[] { Machine + @"Policies\Google\DriveFS", User + @"Google\DriveFS", Machine + @"Google\DriveFS" };
            string mount = keys.Select(key => setting(key, "DefaultMountPoint")).FirstOrDefault(value => !String.IsNullOrWhiteSpace(value));
            string configured = GoogleRoot(DriveMount(mount));
            Add(result, "google-drive", configured == null ?
                googleVolumes().Select(volume => GoogleRoot(DriveMount(volume))) : new[] { configured }, profile);
        }

        if (Installed(programs.Concat(new[] { roaming, local }), @"Dropbox\Client\Dropbox.exe")) {
            Add(result, "dropbox", DropboxRoots(roaming).Concat(DropboxRoots(local)), profile);
        }

        if (Installed(programs, @"Microsoft OneDrive\OneDrive.exe") ||
            Installed(new[] { local }, @"Microsoft\OneDrive\OneDrive.exe")) {
            var accounts = new[] { "Personal" }.Concat(Enumerable.Range(1, 9).Select(index => "Business" + index));
            var paths = accounts.Select(account => setting(User + @"Microsoft\OneDrive\Accounts\" + account, "UserFolder"));
            Add(result, "onedrive", paths.Concat(new[] { environment("OneDriveConsumer"),
                environment("OneDriveCommercial"), environment("OneDrive") }), profile);
        }

        if (Installed(programs, @"Box\Box\Box.exe")) {
            Add(result, "box", new[] { Under(profile, "Box") }, profile);
        }
        return result;
    }

    private static string ReadSetting(string key, string name)
    {
        try { return Registry.GetValue(key, name, null) as string; }
        catch (System.Security.SecurityException) { return null; }
        catch (UnauthorizedAccessException) { return null; }
        catch (IOException) { return null; }
    }

    private static IEnumerable<string> GoogleVolumes()
    {
        DriveInfo[] drives;
        try { drives = DriveInfo.GetDrives(); }
        catch (IOException) { return new string[0]; }
        // Check the normal letter first. The label also finds drive letters changed in the app.
        return drives.OrderBy(drive => !drive.Name.Equals(@"G:\", StringComparison.OrdinalIgnoreCase))
            .Where(IsGoogleVolume).Select(drive => drive.Name);
    }

    private static bool IsGoogleVolume(DriveInfo drive)
    {
        try {
            return drive.DriveType == DriveType.Fixed && drive.IsReady &&
                drive.VolumeLabel.Equals("Google Drive", StringComparison.OrdinalIgnoreCase);
        }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    private static string DriveMount(string value)
    {
        if (value == null) return null;
        var path = Environment.ExpandEnvironmentVariables(value.Trim());
        if (path.Length == 1) path += ":";
        if (path.Length == 2 && path[1] == ':') path += @"\";
        return LocalPath(path);
    }

    private static string GoogleRoot(string mount)
    {
        if (mount == null || !FolderSelection.IsDirectoryPath(mount)) return null;
        var path = Under(mount, "My Drive");
        return FolderSelection.IsDirectoryPath(path) ? path : null;
    }

    private static IEnumerable<string> DropboxRoots(string basePath)
    {
        string path = Under(basePath, @"Dropbox\info.json");
        if (path == null || !FolderSelection.IsDirectoryPath(Path.GetDirectoryName(path))) return new string[0];
        try {
            FileAttributes attributes = File.GetAttributes(path);
            if ((attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0) return new string[0];
            // Dropbox documents this file as folder-location metadata. Do not read other app data.
            using (var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            using (var reader = new StreamReader(file)) {
                var buffer = new char[16385];
                int read = reader.ReadBlock(buffer, 0, buffer.Length);
                if (read == buffer.Length) return new string[0];
                var info = new JavaScriptSerializer { MaxJsonLength = buffer.Length, RecursionLimit = 8 }
                    .DeserializeObject(new string(buffer, 0, read)) as Dictionary<string, object>;
                if (info == null) return new string[0];
                return new[] { "personal", "business" }.Select(account => DropboxPath(info, account)).ToArray();
            }
        } catch (IOException) { return new string[0]; }
          catch (UnauthorizedAccessException) { return new string[0]; }
          catch (ArgumentException) { return new string[0]; }
          catch (InvalidOperationException) { return new string[0]; }
    }

    private static string DropboxPath(Dictionary<string, object> info, string account)
    {
        object entry, path;
        if (!info.TryGetValue(account, out entry)) return null;
        var fields = entry as Dictionary<string, object>;
        return fields != null && fields.TryGetValue("path", out path) ? path as string : null;
    }

    private static bool Installed(IEnumerable<string> bases, string relative)
    {
        return bases.Any(path => File.Exists(Under(path, relative)));
    }

    private static string Under(string parent, string relative)
    {
        return parent == null ? null : Path.Combine(parent, relative);
    }

    private static void Add(Dictionary<string, string[]> result, string service, IEnumerable<string> paths, string profile)
    {
        string[] roots = paths.Select(LocalPath).Where(path => path != null && Directory.GetParent(path) != null &&
            !FolderSelection.IsAncestor(path, profile) && FolderSelection.IsDirectoryPath(path))
            .Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
        if (roots.Length != 0) result.Add(service, roots);
    }

    private static string LocalPath(string path)
    {
        if (String.IsNullOrEmpty(path) || path.Length < 3 || path[1] != ':' ||
            (path[2] != '\\' && path[2] != '/') || path.IndexOf(':', 2) >= 0) return null;
        try {
            string full = Path.GetFullPath(path);
            string root = Path.GetPathRoot(full);
            if (new DriveInfo(root).DriveType == DriveType.Network) return null;
            return full.Length == root.Length ? full : full.TrimEnd('\\');
        } catch (ArgumentException) { return null; }
          catch (IOException) { return null; }
          catch (NotSupportedException) { return null; }
          catch (UnauthorizedAccessException) { return null; }
    }

    // Recheck local signed-in account metadata when clicked; a stale environment
    // root or an installed OneDrive executable alone is not a signed-in account.
    internal static string[] PickerRoots(string service, string[] roots,
        Func<string, string, string> setting = null)
    {
        if (service != "onedrive") return roots;
        if (setting == null) setting = ReadSetting;
        var accounts = new[] { "Personal" }.Concat(Enumerable.Range(1, 9).Select(index => "Business" + index));
        var signedIn = new List<string>();
        foreach (string account in accounts) {
            string key = User + @"Microsoft\OneDrive\Accounts\" + account;
            if (String.IsNullOrWhiteSpace(setting(key, "UserEmail"))) continue;
            string folder = LocalPath(setting(key, "UserFolder"));
            if (folder != null && FolderSelection.IsDirectoryPath(folder)) signedIn.Add(folder);
        }
        var available = roots.Where(root => signedIn.Contains(root, StringComparer.OrdinalIgnoreCase)).ToArray();
        return available.Length == 0 ? null : available;
    }

    internal static string SelectRoot(string path, IEnumerable<string> roots)
    {
        string full = LocalPath(path);
        if (full == null || !roots.Contains(full, StringComparer.OrdinalIgnoreCase) ||
            !FolderSelection.IsDirectoryPath(full)) throw new InvalidDataException("FOLDER_SCOPE");
        return full;
    }

    internal static string SelectChild(string path, IEnumerable<string> roots)
    {
        string full = LocalPath(path);
        if (full == null || !roots.Any(root => full.StartsWith(root + @"\", StringComparison.OrdinalIgnoreCase)) ||
            !FolderSelection.IsDirectoryPath(full)) throw new InvalidDataException("FOLDER_SCOPE");
        return full;
    }
}
