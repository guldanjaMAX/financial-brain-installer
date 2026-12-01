[CmdletBinding()]
param([Parameter(Mandatory=$true)][ValidatePattern('^[a-f0-9]{32}$')][string]$Nonce)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()
$form = New-Object Windows.Forms.Form
$form.Text = 'E2E calibration ' + $Nonce
$form.ClientSize = [Drawing.Size]::new(620, 320)
$form.StartPosition = 'CenterScreen'
$form.TopMost = $true
$button = New-Object Windows.Forms.Button
$button.Name = 'CalibrationButton'
$button.Text = 'Before ' + $Nonce
$button.Location = [Drawing.Point]::new(20, 20)
$button.Size = [Drawing.Size]::new(580, 280)
$button.FlatStyle = 'Flat'
$button.UseVisualStyleBackColor = $false
$button.BackColor = [Drawing.Color]::FromArgb(220, 30, 30)
$button.FlatAppearance.MouseOverBackColor = $button.BackColor
$button.FlatAppearance.MouseDownBackColor = $button.BackColor
$button.ForeColor = [Drawing.Color]::Black
$button.Add_Click({ $button.Text = 'After ' + $Nonce; $button.BackColor = [Drawing.Color]::FromArgb(30, 220, 30); $button.FlatAppearance.MouseOverBackColor = $button.BackColor; $button.FlatAppearance.MouseDownBackColor = $button.BackColor; $button.Refresh() })
$form.Controls.Add($button)
$timer = New-Object Windows.Forms.Timer
$timer.Interval = 45000
$timer.Add_Tick({ $form.Close() })
$timer.Start()
try { $null = $form.ShowDialog() } finally { $timer.Dispose(); $form.Dispose() }
