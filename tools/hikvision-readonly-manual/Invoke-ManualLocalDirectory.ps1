$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'Stop'
$VerbosePreference = 'SilentlyContinue'
$DebugPreference = 'SilentlyContinue'
$InformationPreference = 'SilentlyContinue'
try {
    if ($PSVersionTable.PSEdition -ne 'Desktop' -or $PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1 -or [Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
        [Console]::Out.Write(('{"ok":false,"code":"MANUAL_DIRECTORY_RUNTIME"}' + "`n"))
        exit 1
    }
    $null = Add-Type -Path (Join-Path $PSScriptRoot 'ManualLocalDirectory.cs') -ReferencedAssemblies 'System.dll', 'System.Core.dll' -ErrorAction Stop
    exit ([SmartPmManualLocalDirectoryProtocolV1]::Run())
}
catch {
    [Console]::Out.Write(('{"ok":false,"code":"MANUAL_DIRECTORY_BOOTSTRAP"}' + "`n"))
    exit 1
}
