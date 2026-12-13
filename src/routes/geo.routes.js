import { Router } from 'express';
import { asyncHandler, ApiError } from '../middleware/error.js';
import { lookupPincode, nearestPincode } from '../lib/geo.js';

const router = Router();

// GET /api/geo/pincode/:pin -> the pincode's district, state and map point
router.get(
  '/pincode/:pin',
  asyncHandler(async (req, res) => {
    const hit = lookupPincode(req.params.pin);
    if (!hit) throw new ApiError(404, 'Pincode not found');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.json({ data: hit });
  })
);

// GET /api/geo/reverse?lat=&lng= -> the nearest pincode to a point
router.get(
  '/reverse',
  asyncHandler(async (req, res) => {
    const hit = nearestPincode(Number(req.query.lat), Number(req.query.lng));
    if (!hit) throw new ApiError(404, 'That location is outside India');
    res.json({ data: hit });
  })
);

export default router;
