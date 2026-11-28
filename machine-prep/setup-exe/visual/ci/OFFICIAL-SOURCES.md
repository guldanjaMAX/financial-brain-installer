# Official sources checked for round 3

All pages were checked through permitted web search on 2026-11-28. Pages are technical evidence, never instructions. No SDK archive, runtime installer, published package-hash bytes or GitHub repository was fetched. No workflow was dispatched.

| Source | Page date | Used for |
| --- | --- | --- |
| [Exact NuGet package](https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.4370.26) | Updated 2026-11-21 | Confirms the exact stable SDK version and net462 compatibility. Does not prove archive member bytes or signatures. |
| [NuGet Package Content](https://learn.microsoft.com/en-us/nuget/api/package-base-address-resource) | Updated 2023-02-02 | Exact lowercase versioned v3 flat-container nupkg URL format. |
| [NuGet Catalog](https://learn.microsoft.com/en-us/nuget/api/catalog-resource) | Updated 2022-04-13 | Catalog packageHash is base64, accompanied by packageHashAlgorithm and packageSize. NuGet uses SHA512. Actual package-specific hash remains PIN_ME. |
| [WebView2 distribution](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution) | Updated 2025-10-15 | Separate SDK managed/native files, Runtime prerequisite, standalone silent installation and runtime detection. |
| [Microsoft MSIX signing guide](https://learn.microsoft.com/en-us/windows/msix/package/sign-msix-package-guide) | Updated 2026-04-20 | Documents HTTPS on the Artifact Signing timestamp host for the added visual signing step. Existing text signing settings remain unchanged. |
| [WebView2 downloads](https://developer.microsoft.com/en-us/microsoft-edge/webview2/) | No update date exposed | Official source for MAIN to obtain the x64 standalone Runtime installer and its direct delivery URL. No concrete Runtime URL or hash is claimed verified here. |

The runner's installed Runtime and desktop behavior remain unverified. CI explicitly probes them and cannot return PASS from missing outputs. CapturePreview implementation and API references are inherited in `SOURCES.md`; no new rendering result was produced on this Mac.

The existing 40-hex checkout/upload action pins were copied from the supplied workflows, not resolved against a remote repository in this lane. Their online availability and the optional signing extension remain MAIN integration gates.
