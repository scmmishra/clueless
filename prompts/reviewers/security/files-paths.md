### Files, paths, and uploads (ASVS V12)

- **Path traversal.** Check whether caller-supplied filenames, slugs, or path segments are joined onto a base directory without resolving canonical paths and confirming the target stays inside the root.
- **Symlinks and archive extraction.** Check whether archive extraction or recursive file reads follow symlinks or allow `../` entries to read or overwrite files outside the destination directory.
- **Upload type and serving.** Check whether the code trusts caller-supplied `Content-Type` or extensions, stores executable, HTML, or SVG uploads on a same-origin host, or serves them inline without safe disposition.
- **Object storage and signed URLs.** Check whether bucket keys or presigned upload and download URLs incorporate untrusted segments that let one caller overwrite or read another tenant's files.
- **Unbounded file processing.** Check whether uploads, compressed archives, or untrusted images, PDFs, or XML files are buffered or expanded in memory without size, entry-count, or dimension limits.
