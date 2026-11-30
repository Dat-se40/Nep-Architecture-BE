const HttpError = require('../lib/http-error');

module.exports = function requireDesigner(resolveRole) {
  return async (req, res, next) => {
    try {
      const role = await resolveRole(req.user.id);
      if (role !== 'designer') throw new HttpError(403, 'Bạn cần được duyệt làm Designer.', 'DESIGNER_REQUIRED');
      req.role = role;
      next();
    } catch (error) {
      next(error.status ? error : new HttpError(503, 'Chưa kiểm tra được quyền tài khoản.', 'PERMISSIONS_UNAVAILABLE'));
    }
  };
};
