# Carnet de Champs - petit serveur local (utilise quand Python n'est pas installe)
# sert les fichiers de ce dossier sur http://localhost:8743/ puis ouvre l'appli.
# En cas de souci, voir serveur-local.log dans ce dossier.
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$log = Join-Path $root 'serveur-local.log'
function Log($m) { try { Add-Content -Path $log -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '  ' + $m) } catch {} }
$prefix = 'http://localhost:8743/'
$types = @{ '.html'='text/html; charset=utf-8'; '.js'='application/javascript; charset=utf-8'; '.json'='application/json; charset=utf-8';
  '.png'='image/png'; '.jpg'='image/jpeg'; '.svg'='image/svg+xml'; '.css'='text/css; charset=utf-8'; '.txt'='text/plain; charset=utf-8'; '.ico'='image/x-icon' }
$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add($prefix)
try { $listener.Start(); Log ('serveur demarre sur ' + $prefix + ' dossier ' + $root) }
catch { Log ('demarrage impossible : ' + $_.Exception.Message); Start-Process 'https://lud86.github.io/Carnet-de-champs/'; exit }
Start-Process ($prefix + 'carnet-de-champs.html')
while ($listener.IsListening) {
  $ctx = $null
  try {
    $ctx = $listener.GetContext()
    $rel = [Uri]::UnescapeDataString($ctx.Request.Url.AbsolutePath).TrimStart('/').Replace('/', '\')
    if ($rel -eq '' -or $rel.EndsWith('\')) { $rel = $rel + 'index.html' }
    $file = [IO.Path]::GetFullPath([IO.Path]::Combine($root, $rel))
    $res = $ctx.Response
    $res.Headers.Add('Cache-Control', 'no-cache')
    if ($file.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) -and [IO.File]::Exists($file)) {
      $ext = [IO.Path]::GetExtension($file).ToLower()
      if ($types.ContainsKey($ext)) { $res.ContentType = $types[$ext] } else { $res.ContentType = 'application/octet-stream' }
      $bytes = [IO.File]::ReadAllBytes($file)
      $res.ContentLength64 = $bytes.Length
      $res.OutputStream.Write($bytes, 0, $bytes.Length)
    } else { $res.StatusCode = 404 }
    $res.OutputStream.Close()
  } catch { Log ('requete : ' + $_.Exception.Message); try { if ($ctx) { $ctx.Response.Abort() } } catch {} }
}
