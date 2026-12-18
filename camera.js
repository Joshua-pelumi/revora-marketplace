// REVORA in-app camera: listing photos can only be SNAPPED live, never picked from a gallery or file.
// Works on phones (back camera first) and on laptops / desktops with a webcam.
// A computer without any camera cannot add listing photos; the seller is told to use their phone.
window.PhotoCapture = (() => {
  const MAX_SIDE = 1280;          // full photo shown on the item page
  const THUMB_SIDE = 640;         // cover picture used on listing cards
  const MAX_CHARS = 850000;       // keeps each photo well under the server's limit

  function supported() { return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia); }

  function resize(source, w, h, side, quality) {
    const scale = Math.min(1, side / Math.max(w, h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(w * scale); canvas.height = Math.round(h * scale);
    canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height);
    let q = quality, url = canvas.toDataURL('image/jpeg', q);
    while (url.length > MAX_CHARS && q > 0.4) { q -= 0.1; url = canvas.toDataURL('image/jpeg', q); }
    return url;
  }

  // Makes a smaller copy of a photo (for the listing card).
  function thumbnail(dataUrl) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(resize(img, img.naturalWidth, img.naturalHeight, THUMB_SIDE, 0.72));
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    });
  }

  function errorText(error) {
    const name = error && error.name;
    if (!supported()) return 'This browser cannot open the camera. Open REVORA in Chrome or Safari on your phone to take listing photos.';
    if (name === 'NotAllowedError' || name === 'SecurityError') return 'Camera access is blocked. Allow the camera for this site in your browser settings, then try again.';
    if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No camera was found on this device. Please list your item from a phone, or a laptop with a webcam.';
    if (name === 'NotReadableError') return 'Your camera is being used by another app. Close that app and try again.';
    return 'The camera could not start. Please try again.';
  }

  /** Opens the live camera. Resolves with a JPEG data URL, or null if the seller cancels. */
  function open({ title = 'Take a photo' } = {}) {
    return new Promise((resolve) => {
      let stream = null, facing = 'environment', still = null;
      const sheet = document.createElement('div');
      sheet.className = 'camera-sheet';
      sheet.setAttribute('role', 'dialog'); sheet.setAttribute('aria-modal', 'true'); sheet.setAttribute('aria-label', title);
      sheet.innerHTML = `<div class="camera-card">
        <div class="camera-top"><strong>${esc(title)}</strong><button type="button" class="modal-close" data-cam="cancel" aria-label="Close camera">×</button></div>
        <div class="camera-stage"><video playsinline autoplay muted></video><img alt="Photo you just took" hidden><p class="camera-msg" hidden></p></div>
        <p class="camera-tip">Use good light and show the whole item. Photos are taken live — gallery and internet pictures can't be used.</p>
        <div class="camera-actions" data-mode="live">
          <button type="button" class="button button-outline" data-cam="flip">Switch camera</button>
          <button type="button" class="button button-accent" data-cam="snap">${UI.icon('camera')} Snap photo</button>
        </div>
        <div class="camera-actions" data-mode="review" hidden>
          <button type="button" class="button button-outline" data-cam="retake">Retake</button>
          <button type="button" class="button button-accent" data-cam="use">${UI.icon('check')} Use this photo</button>
        </div>
      </div>`;
      document.body.appendChild(sheet); document.body.style.overflow = 'hidden';
      const video = sheet.querySelector('video'), img = sheet.querySelector('img'), msg = sheet.querySelector('.camera-msg');
      const live = sheet.querySelector('[data-mode="live"]'), review = sheet.querySelector('[data-mode="review"]');
      const snapBtn = sheet.querySelector('[data-cam="snap"]'), flipBtn = sheet.querySelector('[data-cam="flip"]');

      function stop() { if (stream) stream.getTracks().forEach((t) => t.stop()); stream = null; }
      function close(result) { stop(); sheet.remove(); document.body.style.overflow = ''; document.removeEventListener('keydown', onKey); resolve(result); }
      function onKey(e) { if (e.key === 'Escape') close(null); }
      function showError(error) { video.hidden = true; msg.hidden = false; msg.textContent = errorText(error); snapBtn.disabled = true; flipBtn.hidden = true; }

      async function start() {
        stop(); snapBtn.disabled = true; video.hidden = false; img.hidden = true; msg.hidden = true;
        live.hidden = false; review.hidden = true;
        if (!supported()) return showError();
        try {
          stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: facing }, width: { ideal: 1920 }, height: { ideal: 1440 } }, audio: false });
          video.srcObject = stream; await video.play().catch(() => {});
          snapBtn.disabled = false;
          const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
          flipBtn.hidden = cams.length < 2;
        } catch (error) { showError(error); }
      }

      sheet.addEventListener('click', (e) => {
        const act = e.target.closest('[data-cam]')?.dataset.cam;
        if (act === 'cancel') close(null);
        if (act === 'flip') { facing = facing === 'environment' ? 'user' : 'environment'; start(); }
        if (act === 'snap' && video.videoWidth) {
          still = resize(video, video.videoWidth, video.videoHeight, MAX_SIDE, 0.82);
          stop(); img.src = still; img.hidden = false; video.hidden = true; live.hidden = true; review.hidden = false;
        }
        if (act === 'retake') start();
        if (act === 'use' && still) close(still);
      });
      document.addEventListener('keydown', onKey);
      start();
    });
  }
  return { open, thumbnail, supported };
})();
