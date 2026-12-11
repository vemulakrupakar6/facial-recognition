$originalAiToken = $env:AI_TOKEN
if (-not $originalAiToken) {
    Push-Location -LiteralPath (Join-Path $PSScriptRoot '..\backend')
    try {
        $readAiToken = @'
const { readFileSync } = require('node:fs');
const { parse } = require('dotenv');
process.stdout.write(parse(readFileSync('.env')).AI_TOKEN || '');
'@
        $aiToken = $readAiToken | & node
        if ($LASTEXITCODE -ne 0 -or -not $aiToken) {
            throw 'Set AI_TOKEN in backend/.env or in this PowerShell session.'
        }
        $env:AI_TOKEN = $aiToken
    } finally {
        Pop-Location
    }
}

Push-Location -LiteralPath $PSScriptRoot
try {
    & '.\.venv\Scripts\python.exe' -m uvicorn app.main:api --host 127.0.0.1 --port 8000
} finally {
    $env:AI_TOKEN = $originalAiToken
    Pop-Location
}
