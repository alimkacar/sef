#!/bin/zsh -l
# sef'i başlatır: Finder'da çift tıkla veya ./sef.command [klasör]

app=${0:A:h}

fail() {
  print -u2 "\n$1"
  [[ -t 0 ]] && read -k1 "?Kapatmak için bir tuşa bas."
  exit 1
}

command -v node >/dev/null || fail "Node bulunamadı. Node 22+ kur: brew install node"
(( ${$(node -p 'process.versions.node')%%.*} >= 22 )) || fail "Node 22+ gerekli, kurulu olan: $(node -v)"

if [[ ! -d $app/node_modules ]]; then
  print "Bağımlılıklar kuruluyor..."
  npm --prefix "$app" install || fail "npm install başarısız."
fi

# Derleme yoksa veya kaynak daha yeniyse derle.
if [[ ! -f $app/dist/main.js || -n $(find "$app/src" "$app"/tsconfig*.json -type f -newer "$app/dist/main.js" | head -1) ]]; then
  print "Derleniyor..."
  npm --prefix "$app" run build || fail "Derleme başarısız."
fi

folder=$1
if [[ -z $folder && -t 0 ]]; then
  print "Çalışma klasörü (sürükleyip bırakabilirsin; Enter: $app)"
  read "folder?> " # -r yok: sürüklenen yoldaki '\ ' kaçışları çözülsün
fi
folder=${folder:-$app}
folder=${folder/#\~/$HOME}
[[ -d $folder ]] || fail "Klasör bulunamadı: $folder"

cd "$folder" || fail "Klasöre girilemedi: $folder"
node "$app/dist/main.js" || fail "sef hata ile kapandı."
