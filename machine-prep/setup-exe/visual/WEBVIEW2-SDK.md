# Exact WebView2 SDK input for MAIN

This lane fetched no SDK bytes. The example lock deliberately contains PIN_ME values and cannot pass preparation or build. MAIN supplies the reviewed lock at `dependencies/webview2-sdk.lock.json` in the installer checkout before signing.

| Input | Exact value |
| --- | --- |
| NuGet package | Microsoft.Web.WebView2 |
| Version | 1.0.4370.26, stable, published 2026-11-21 |
| Package page | https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.4370.26 |
| Exact archive URL | https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.4370.26/microsoft.web.webview2.1.0.4370.26.nupkg |
| Core managed assembly | lib/net462/Microsoft.Web.WebView2.Core.dll |
| WinForms managed assembly | lib/net462/Microsoft.Web.WebView2.WinForms.dll |
| Native x64 loader | runtimes/win-x64/native/WebView2Loader.dll |

The package/version comes from the [official NuGet entry](https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.4370.26), last updated 2026-11-21, checked 2026-11-28. The three archive members are the exact paths required by the existing extraction code. Their presence and bytes remain unverified until MAIN fetches the package; stop on a missing/duplicate member instead of substituting another framework or architecture. Microsoft documents the managed Core and WinForms assemblies and architecture-specific loader as [separate application dependencies](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution), updated 2025-10-15. The Evergreen Runtime is a separate prerequisite on the Windows machine.

MAIN's preparation procedure:

1. On an approved host, fetch only the exact official archive above into a fresh review directory. Do not use a floating NuGet version. No fetch command is executed by this lane.
2. Record its exact byte count and SHA-256 using `Get-FileHash -Algorithm SHA256`. Independently inspect the package identity/version and require each listed member exactly once. Extract only those three files into a fresh SDK directory, retaining the archive for provenance.
3. Record each DLL's SHA-256. Require Windows `Get-AuthenticodeSignature` to return `Valid` and the signer simple name `Microsoft Corporation` for all three DLLs. Do not replace a failed check with a presence check. Keep the Windows trust log with the package receipt.
4. Copy `webview2-sdk.lock.example.json` to the reviewed checkout as `dependencies/webview2-sdk.lock.json`. Replace `PIN_ME_PACKAGE_BYTE_COUNT` with a positive integer, `PIN_ME_PACKAGE_SHA256` with the package's lowercase 64-hex hash, and the three `PIN_ME_DLL_SHA256` values with the matching DLL hashes. Keep the package, version and URL unchanged. Review and commit that concrete lock through MAIN's approved integration process.
5. Run `prepare-webview-sdk.ps1` with that reviewed lock and a fresh destination. It validates package size/hash, the exact official URL/version, the allowlisted DLL member paths, their hashes and Microsoft signatures. `build.ps1` separately rechecks the DLL identities and signatures even when given an existing SDK directory. Its unsigned host is then embedded in our launcher; the existing protected signing workflow signs our EXE. Microsoft's DLLs are never resigned with our certificate.
6. Compile, verify all eleven embedded bundle entries and source bytes, sign our EXE, and run the native capture/smoke gate. Keep this SDK receipt correlated with the exact source and signed artifact receipt. No PIN_ME lock is release evidence.

The DLL trust gate uses the official Windows [Get-AuthenticodeSignature](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.security/get-authenticodesignature?view=powershell-5.1) API; that reference exposes no page-update date in the retrieved page, checked 2026-11-28. The signature-mock suite exercises decisions only. A real Windows trust result is still required.

## Round 3 published hash and CI input

The SDK lock now also contains `sha512: PIN_ME_WEBVIEW2_SHA512`. No package bytes or published package hash were fetched in this lane. The exact version was reconfirmed on [official NuGet](https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.4370.26), page updated 2026-11-21, checked 2026-11-28. The flat-container archive URL follows Microsoft's [Package Content API](https://learn.microsoft.com/en-us/nuget/api/package-base-address-resource), page date recorded in `ci/OFFICIAL-SOURCES.md`.

NuGet's [catalog leaf documentation](https://learn.microsoft.com/en-us/nuget/api/catalog-resource) specifies base64 `packageHash`, `packageHashAlgorithm` and `packageSize`. MAIN must retrieve the actual catalog leaf for this package/version through its published catalog, confirm algorithm SHA512 and identity, and retain that leaf with the pin review. Do not invent a `.nupkg.sha512` API or substitute the package's SHA-256 for the catalog hash. CI checks this pinned base64 SHA-512 after the independently pinned SHA-256 and exact size, and before extracting DLLs. Unfilled package or DLL pins fail before transport with `SDK_PIN_ME_REQUIRED`.

The three exact member paths above remain unverified from archive bytes. Missing/duplicate members, hash mismatches or a non-Valid/non-Microsoft signer still fail. The Runtime is a distinct dependency: Microsoft's [distribution guidance](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution), updated 2025-10-15, explains Evergreen standalone silent installation. Round 3 CI checks the runtime API and optionally installs only a pinned, Microsoft-signed x64 standalone installer on its disposable runner. Get the direct installer through the [official WebView2 download page](https://developer.microsoft.com/en-us/microsoft-edge/webview2/), which exposes no update date, checked 2026-11-28. No runtime bytes were fetched or installed here.
