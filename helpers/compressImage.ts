const MAX_EDGE = 1600;
const JPEG_QUALITY = 0.82;

/**
 * Shrinks a photo in the browser before upload. Returns the original file if
 * it can't be decoded here, or if re-encoding would not make it smaller.
 */
export async function compressImage(file: File): Promise<File> {
    // Re-encoding would drop a GIF's animation.
    if (!file.type.startsWith('image/') || file.type === 'image/gif') {
        return file;
    }

    try {
        const bitmap = await createImageBitmap(file, {
            imageOrientation: 'from-image',
        });
        const scale = Math.min(
            1,
            MAX_EDGE / Math.max(bitmap.width, bitmap.height)
        );

        const canvas = document.createElement('canvas');
        canvas.width = Math.round(bitmap.width * scale);
        canvas.height = Math.round(bitmap.height * scale);

        const context = canvas.getContext('2d');
        if (!context) return file;

        // JPEG has no transparency, which would otherwise turn black.
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.imageSmoothingQuality = 'high';
        context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        bitmap.close();

        const blob = await new Promise<Blob | null>((resolve) =>
            canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY)
        );
        if (!blob || blob.size >= file.size) return file;

        const name = `${file.name.replace(/\.[^.]+$/, '')}.jpg`;
        return new File([blob], name, { type: 'image/jpeg' });
    } catch (error) {
        console.warn('Could not compress image, uploading original:', error);
        return file;
    }
}
