const form = document.querySelector("#resize-form");
const fileInput = document.querySelector("#resize-file");
const targetInput = document.querySelector("#target-size");
const originalSize = document.querySelector("#original-size");
const error = document.querySelector("#resize-error");
const button = form.querySelector("button");
const download = document.querySelector("#resize-download");
let resultUrl;

function clearResult() {
  if (resultUrl) URL.revokeObjectURL(resultUrl);
  resultUrl = undefined;
  download.removeAttribute("href");
  download.hidden = true;
  error.hidden = true;
}

targetInput.addEventListener("input", clearResult);

fileInput.addEventListener("change", () => {
  const file = fileInput.files[0];
  originalSize.textContent = file ? `Original: ${file.size / 1000} KB` : "";
  clearResult();
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const file = fileInput.files[0];
  const target = targetInput.valueAsNumber * 1000;
  clearResult();
  for (const control of [fileInput, targetInput, button]) control.disabled = true;

  try {
    const jpeg = await fitPhoto(file, target);
    resultUrl = URL.createObjectURL(jpeg);
    download.href = resultUrl;
    download.download = `${file.name.replace(/\.[^.]+$/, "")}-${target / 1000}KB.jpg`;
    download.textContent = `Download (${target / 1000} KB)`;
    download.hidden = false;
  } catch {
    error.textContent = "Could not resize this photo. Try another JPG, PNG, or WebP.";
    error.hidden = false;
  } finally {
    for (const control of [fileInput, targetInput, button]) control.disabled = false;
  }
});

async function fitPhoto(file, target) {
  const image = await createImageBitmap(file);
  try {
    const signature = new Uint8Array(await file.slice(0, 3).arrayBuffer());
    if (signature[0] === 255 && signature[1] === 216 && signature[2] === 255 && fits(file, target)) {
      return padJpeg(file, target);
    }

    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", { alpha: false });
    let scale = Math.min(1, 4096 / Math.max(image.width, image.height));
    while (true) {
      canvas.width = Math.max(1, Math.floor(image.width * scale));
      canvas.height = Math.max(1, Math.floor(image.height * scale));
      context.fillStyle = "#fff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.imageSmoothingQuality = "high";
      context.drawImage(image, 0, 0, canvas.width, canvas.height);

      const highQuality = await encode(canvas, 0.95);
      if (fits(highQuality, target)) return padJpeg(highQuality, target);

      let low = 0.25;
      let high = 0.95;
      let best = await encode(canvas, low);
      if (fits(best, target)) {
        for (let attempt = 0; attempt < 7; attempt++) {
          const quality = (low + high) / 2;
          const jpeg = await encode(canvas, quality);
          if (fits(jpeg, target)) {
            best = jpeg;
            low = quality;
          } else {
            high = quality;
          }
        }
        return padJpeg(best, target);
      }

      if (canvas.width === 1 && canvas.height === 1) throw new Error("Target too small");
      scale *= 0.7;
    }
  } finally {
    image.close();
  }
}

function encode(canvas, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((jpeg) => jpeg ? resolve(jpeg) : reject(new Error("JPEG encoding failed")), "image/jpeg", quality);
  });
}

function fits(jpeg, target) {
  return jpeg.size === target || jpeg.size <= target - 4;
}

function padJpeg(jpeg, target) {
  if (jpeg.size === target) return jpeg;
  const parts = [jpeg.slice(0, 2)];
  let remaining = target - jpeg.size;
  // JPEG comment segments add bytes without changing the decoded image.
  while (remaining > 0) {
    let size = Math.min(65537, remaining);
    const tail = remaining - size;
    if (tail > 0 && tail < 4) size -= 4;
    const segment = new Uint8Array(size);
    segment.set([255, 254, (size - 2) >> 8, (size - 2) & 255]);
    parts.push(segment);
    remaining -= size;
  }
  parts.push(jpeg.slice(2));
  return new Blob(parts, { type: "image/jpeg" });
}
