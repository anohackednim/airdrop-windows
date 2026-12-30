# AirDrop (Windows ↔ Telefon Yerel Aktarım)

**Aynı Wi-Fi ağında çalışan, sıfır harici sunuculu, hızlı Telefon ↔ PC dosya ve pano aktarımı.**

Veriler internetten veya buluttan geçmez; tamamen kendi ev/ofis Wi-Fi ağında kalır.

## Özellikler

- **Yüksek Hız (Native HTTP Akışı):** Telefon → PC ve PC → Telefon dosya aktarımı doğrudan yerel HTTP akışıyla Wi-Fi'nin tam hızında çalışır.
- **Sıfır Kurulumlu Telefon Arayüzü:** Telefona uygulama yüklemen gerekmez; tarayıcıdan `http://airdrop.local:47820` adresini açman yeterli (QR kod şart değil).
- **İlk Bağlantıda PC Onayı:** Yeni telefon ancak sen PC'de **İzin Ver** dersen bağlanır; iki ekranda aynı 4 haneli kod görünür. Sonraki bağlantılar otomatiktir. İzni tepsideki **İzinli Telefonlar** menüsünden kaldırabilirsin.
- **Oturum Şifrelemesi:** Pano, metin ve kontrol mesajları `ChaCha20-Poly1305` ile şifrelenir. Dosyalar hız için ağda düz HTTP ile, oturuma özel bağlantı anahtarıyla taşınır ve eşleşme anahtarı ilk bağlantıda ağdan geçer. Bu yüzden güvenmediğin (kafe, otel gibi) ağlarda kullanma.
- **İki Yönlü Uçuş Animasyonu:**
  - **Telefon → PC:** Fotoğraf, video veya herhangi bir dosyayı yukarı fırlat; animasyonla PC'ye uçar ve **Masaüstü** klasörüne kaydedilir.
  - **PC → Telefon:** PC'deki dosya veya klasörü ekranın sağ üst köşesine sürükleyip bırak; telefonuna anında düşer (klasörler otomatik ZIP'lenir ve çıkışta geçici ZIP'ler temizlenir).
- **Akıllı Pano & Link Paylaşımı:** Telefondan gönderilen linkler PC'de doğrudan tarayıcıda açılır, metinler panoya kopyalanır. Akıllı Pano Kalkanı şifre/kart/API anahtarı gibi hassas verileri otomatik engeller.
- **Arka Plan & Otomatik Başlangıç Yok:** Sadece ihtiyaç duyduğunda açarsın; sistem tepsisinden **Çıkış** dediğinde Electron dahil tamamen kapanır.

## Gereksinimler

- Windows 10 / 11
- [Node.js](https://nodejs.org/) (v18+)

## Kurulum ve Çalıştırma

```powershell
git clone https://github.com/anohackednim/airdrop-windows.git
cd airdrop-windows
npm install
npm start
```

Başlat Menüsü kısayolu oluşturmak istersen:
```powershell
npm run shortcuts
```

İlk kullanımda telefon bağlanmazsa sağ alttaki AirDrop tepsi simgesine sağ tıklayıp **"Güvenlik Duvarına İzin Ver"** seçeneğine tıkla (sadece özel ev/ofis ağı için izin verir).

## Testler

```powershell
npm test
```
