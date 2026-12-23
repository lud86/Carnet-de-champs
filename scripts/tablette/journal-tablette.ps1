# Carnet de Champs - journal AgOpenGPS propre a CETTE tablette
#
# Les 4 tablettes partagent le meme dossier OneDrive : elles ecrivent toutes
# dans le meme AgOpenGPS_Events_Log.txt et OneDrive le remplace sans cesse par
# la version d'une autre tablette. Le Carnet ne pouvait donc pas savoir quelle
# tablette avait charge quel outil.
#
# Ce script tourne en arriere-plan (lance par Lancer-Carnet-de-Champs.bat) et :
#  - recopie dans AgOpenGPS_Events_Log-TAB-<nom de la tablette>.txt, a cote du
#    journal d'AgOpenGPS, uniquement les lignes que CETTE tablette y ajoute
#    (si OneDrive remplace le fichier par celui d'une autre tablette, rien n'est recopie) ;
#  - ecrit l'outil charge dans AgOpenGPS (lu dans le registre Windows) au
#    demarrage et a chaque changement, pour que le Carnet connaisse toujours
#    l'outil de chaque tablette.
# Chaque tablette n'ecrit que son propre fichier : pas de conflit OneDrive.
# Journal de ce script : journal-tablette.log (dans le dossier du Carnet).

$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$selfLog = Join-Path $here 'journal-tablette.log'
function Log([string]$m) {
  try { Add-Content -Path $selfLog -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $m) } catch {}
}

# une seule copie du script a la fois
$mutex = New-Object System.Threading.Mutex($false, 'Local\CarnetDeChampsJournalTablette')
if (-not $mutex.WaitOne(0)) { exit }

$machine = ($env:COMPUTERNAME -replace '[^A-Za-z0-9_-]', '')
if (-not $machine) { $machine = 'TABLETTE' }
$inv = [Globalization.CultureInfo]::InvariantCulture
$utf8 = New-Object System.Text.UTF8Encoding($false)

function RegTool {
  try {
    $k = Get-ItemProperty -Path 'HKCU:\Software\AgOpenGPS' -ErrorAction Stop
    foreach ($n in 'ToolProfileName', 'VehicleFileName') {
      $v = $k.$n
      if ($v -and ("$v").Trim() -and ("$v").Trim() -ne 'Default') { return (("$v").Trim() -replace '\.xml$', '') }
    }
  } catch {}
  return $null
}

function FindLog {
  $roots = @()
  try {
    $wd = (Get-ItemProperty -Path 'HKCU:\Software\AgOpenGPS' -ErrorAction Stop).WorkingDirectory
    if ($wd -and $wd -ne 'Default') { $roots += $wd }
  } catch {}
  $roots += @($env:OneDrive, $env:OneDriveConsumer, $env:OneDriveCommercial, 'D:\OneDrive', (Join-Path $env:USERPROFILE 'OneDrive'), [Environment]::GetFolderPath('MyDocuments'))
  $best = $null
  foreach ($r in ($roots | Where-Object { $_ } | Select-Object -Unique)) {
    if (-not (Test-Path -LiteralPath $r)) { continue }
    try {
      $f = Get-ChildItem -LiteralPath $r -Filter 'AgOpenGPS_Events_Log.txt' -Recurse -Depth 5 -File -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
      if ($f -and (-not $best -or $f.LastWriteTime -gt $best.LastWriteTime)) { $best = $f }
    } catch {}
  }
  return $best
}

function ReadShared([string]$p) {
  $fs = [IO.File]::Open($p, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]'ReadWrite, Delete')
  try { $sr = New-Object IO.StreamReader($fs, $utf8, $true); return $sr.ReadToEnd() } finally { $fs.Dispose() }
}

$src = $null; $dst = $null; $prev = $null; $lastTool = $null; $anchorDay = ''; $lastSearch = [datetime]::MinValue

function Write-Dst([string]$s) {
  if (-not $dst) { return }
  $now = Get-Date
  $day = $now.ToString('yyyy-MM-dd')
  $pre = ''
  # ligne de date : le journal d'AgOpenGPS ne donne que l'heure sur la plupart des lignes
  if ($script:anchorDay -ne $day) {
    $pre = $now.ToString('HH:mm:ss') + '-> Program Started: ' + $now.ToString('dddd, d MMMM yyyy HH:mm', $inv) + "`r`n"
    $script:anchorDay = $day
  }
  [IO.File]::AppendAllText($dst, $pre + $s, $utf8)
}

Log "demarrage sur $machine"
while ($true) {
  try {
    if (-not $src -or -not (Test-Path -LiteralPath $src)) {
      if (((Get-Date) - $lastSearch).TotalMinutes -ge 5) {
        $lastSearch = Get-Date
        $f = FindLog
        if ($f) {
          $src = $f.FullName
          $dst = Join-Path $f.DirectoryName ("AgOpenGPS_Events_Log-TAB-" + $machine + ".txt")
          $prev = $null; $anchorDay = ''
          Log "journal AgOpenGPS : $src -> $dst"
        } else { Log 'journal AgOpenGPS introuvable (nouvel essai dans 5 min)' }
      }
    }
    if ($src -and (Test-Path -LiteralPath $src)) {
      $t = RegTool
      if ($t -and $t -ne $lastTool) {
        Write-Dst ((Get-Date).ToString('HH:mm:ss') + "-> Tool Loaded: " + $t + "`r`n")
        $lastTool = $t
      }
      $txt = ReadShared $src
      if ($null -eq $prev) {
        $prev = $txt  # point de depart : ce qui est deja la peut venir d'une autre tablette
      } elseif ($txt.Length -gt $prev.Length -and $txt.StartsWith($prev, [StringComparison]::Ordinal)) {
        $add = $txt.Substring($prev.Length)
        $cut = $add.LastIndexOf("`n")
        if ($cut -ge 0) {
          Write-Dst ($add.Substring(0, $cut + 1))
          $prev = $prev + $add.Substring(0, $cut + 1)
        }
      } elseif ($txt -ne $prev) {
        # fichier remplace (OneDrive : version d'une autre tablette) ou recommence : on repart de la
        $prev = $txt
      }
    }
  } catch { Log ('erreur : ' + $_.Exception.Message) }
  Start-Sleep -Seconds 15
}
