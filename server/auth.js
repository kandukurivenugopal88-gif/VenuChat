function requireAuthentication(pool) {
  return async (req, res, next) => {
    try {
      if (!req.session.userId) {
        res.status(401).json({ error: "Please sign in to continue." });
        return;
      }

      const { rows } = await pool.query(
        `
          SELECT id, username, email, display_name AS "displayName", role, is_active AS "isActive"
          FROM users
          WHERE id = $1
        `,
        [req.session.userId]
      );
      const user = rows[0];

      if (!user || !user.isActive) {
        res.status(401).json({ error: "Your account is unavailable. Please contact an administrator." });
        return;
      }
      if (user.role === "admin") {
        res.status(403).json({ error: "Administrator accounts must sign in at /admin." });
        return;
      }

      req.user = user;
      next();
    } catch (error) {
      next(error);
    }
  };
}

function requireAdmin(pool) {
  return async (req, res, next) => {
    try {
      if (!req.session.userId) {
        res.status(401).json({ error: "Please sign in with an administrator account." });
        return;
      }

      const { rows } = await pool.query(
        `
          SELECT id, username, email, display_name AS "displayName", role, is_active AS "isActive"
          FROM users
          WHERE id = $1
        `,
        [req.session.userId]
      );
      const user = rows[0];

      if (!user || !user.isActive) {
        res.status(401).json({ error: "Your account is unavailable. Please contact an administrator." });
        return;
      }
      if (user.role !== "admin") {
        res.status(403).json({ error: "Administrator access is required." });
        return;
      }
      if (req.session.authSurface !== "admin") {
        res.status(401).json({ error: "Admin sign-in is required." });
        return;
      }

      req.user = user;
      next();
    } catch (error) {
      next(error);
    }
  };
}

function createUserSession(req, userId, authSurface = "viewer") {
  return new Promise((resolve, reject) => {
    req.session.regenerate((error) => {
      if (error) {
        reject(error);
        return;
      }

      req.session.userId = userId;
      req.session.authSurface = authSurface;
      req.session.save((saveError) => {
        if (saveError) {
          reject(saveError);
          return;
        }

        resolve();
      });
    });
  });
}

module.exports = { requireAuthentication, requireAdmin, createUserSession };
