#!/usr/bin/env bash
# Imprime "<versão> <commit>" da última release da upstream contida em HEAD,
# ou nada quando não há nenhuma. Só o fork (axis-digital) usa: a imagem dele
# passa a declarar APP_VERSION = essa versão, e o agente da VPS confere a tag
# na upstream (hostgator-setup-kit/_runtime.sh). Com as duas coisas, ele
# confirma a execução e o rodapé mostra "Versão X.Y.Z · Personalizada". Ver
# docs/axis-fork.md, seção "Versão base no rodapé".
set -euo pipefail

UPSTREAM_URL="${UPSTREAM_URL:-https://github.com/melgarafael/DeskcommCRM.git}"

# O checkout do Actions é raso (1 commit). O grafo de commits, sem árvores
# nem blobs (`tree:0`), basta para `git tag --merged` e custa poucos MB.
if [ "$(git rev-parse --is-shallow-repository)" = true ]; then
  git fetch --quiet --no-tags --filter=tree:0 --unshallow origin
fi
git remote get-url upstream >/dev/null 2>&1 || git remote add upstream "$UPSTREAM_URL"
git fetch --quiet --no-tags --filter=tree:0 upstream '+refs/tags/v*:refs/tags/v*'

tag="$(git tag --merged HEAD --list 'v*' | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -n 1 || true)"
[ -n "$tag" ] || exit 0
printf '%s %s\n' "${tag#v}" "$(git rev-parse "${tag}^{commit}")"
