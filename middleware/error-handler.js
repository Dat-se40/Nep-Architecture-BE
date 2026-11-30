function errorHandler(error, req, res, next) {
  if (res.headersSent) return next(error);

  if (error.name === 'ZodError') {
    const fields = error.flatten().fieldErrors;
    const formErrors = error.flatten().formErrors;
    if (formErrors.length) fields._form = formErrors;
    return res.status(422).json({ error: 'Dữ liệu chưa hợp lệ.', code: 'VALIDATION_ERROR', fields });
  }
  if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON không hợp lệ.', code: 'INVALID_JSON' });
  if (error.type === 'entity.too.large' || error.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'Tệp hoặc dữ liệu vượt quá kích thước cho phép.', code: 'PAYLOAD_TOO_LARGE' });
  }
  if (error.name === 'MulterError') return res.status(400).json({ error: 'Tệp hoặc trường upload không hợp lệ.', code: 'INVALID_UPLOAD' });
  if (error.status) return res.status(error.status).json({ error: error.message, code: error.code || ({ 400: 'BAD_REQUEST', 401: 'UNAUTHENTICATED', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 409: 'CONFLICT', 422: 'VALIDATION_ERROR', 429: 'RATE_LIMITED', 502: 'STORAGE_ERROR', 503: 'SERVICE_UNAVAILABLE' }[error.status] || 'REQUEST_FAILED'), ...(error.fields ? { fields: error.fields } : {}) });
  if (error.code === 'P2002') return res.status(409).json({ error: 'Dữ liệu hoặc yêu cầu đang hoạt động đã tồn tại.', code: 'DUPLICATE' });
  if (error.code === 'P2003') return res.status(400).json({ error: 'Người thiết kế hoặc ảnh được chọn không tồn tại.', code: 'INVALID_REFERENCE' });
  if (error.code === 'P2025') return res.status(404).json({ error: 'Không tìm thấy dữ liệu.', code: 'NOT_FOUND' });
  if (error.code === 'P2034') return res.status(409).json({ error: 'Dữ liệu vừa thay đổi. Vui lòng tải lại và thử lại.', code: 'CONCURRENT_UPDATE' });

  console.error('Request failed:', error.code || error.name);
  return res.status(500).json({ error: 'Không thể xử lý yêu cầu. Vui lòng thử lại.', code: 'INTERNAL_ERROR' });
}

module.exports = errorHandler;
