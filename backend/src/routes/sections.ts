import { Router } from 'express';
import { z } from 'zod';
import ExcelJS from 'exceljs';
import { prisma } from '../index.js';
import { pool } from '../nativeDb.js';
import { authenticate, authorize, AuthRequest, getScopedLocationId } from '../middleware/auth.js';
import { validate } from '../middleware/validation.js';
import { LocationResolverService } from '../services/locationResolver.js';
import { excelToCsv } from '../services/employeeImportService.js';
import { parseCsv } from '../services/employeeCsvService.js';
import { socketIO } from '../socket.js';

const router = Router();

router.use(authenticate);

const sectionSchema = z.object({
  body: z.object({
    name: z.string().min(2).max(100),
    code: z.string().min(2).max(20).toUpperCase(),
    locationId: z.string().min(1),
    floorId: z.string().min(1),
    departmentId: z.string().optional(),
    supervisorId: z.string().optional(),
  }),
});

router.get('/', authorize('VIEW'), async (req: AuthRequest, res) => {
  try {
    const { locationId, floorId, page = 1, limit = 20 } = req.query;
    const skip = (Number(page) - 1) * Number(limit);
    
    const scopedLocId = getScopedLocationId(req.user, locationId);
    const where: any = {};
    if (scopedLocId) where.locationId = scopedLocId;
    if (floorId) where.floorId = floorId;
    
    const [sections, total] = await Promise.all([
      prisma.section.findMany({
        where,
        skip,
        take: Number(limit),
        orderBy: { name: 'asc' },
        include: {
          floor: { select: { id: true, name: true } },
          department: { select: { id: true, name: true } },
          supervisor: { select: { id: true, fullName: true, email: true } },
          _count: { select: { sellingPoints: true, employees: true } },
        },
      }),
      prisma.section.count({ where }),
    ]);
    
    res.json({ sections, total, page: Number(page), limit: Number(limit) });
  } catch (error) {
    console.error('Get sections error:', error);
    res.status(500).json({ error: 'Failed to get sections' });
  }
});

router.get('/template/excel', authorize('VIEW'), async (_req: AuthRequest, res) => {
  try {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Sections');
    sheet.columns = [
      { header: 'section_code', key: 'code', width: 18 },
      { header: 'section_name', key: 'name', width: 28 },
      { header: 'location_code', key: 'locationCode', width: 16 },
      { header: 'floor_name', key: 'floorName', width: 20 },
      { header: 'department_name', key: 'departmentName', width: 22 },
    ];
    sheet.getRow(1).font = { bold: true };
    sheet.addRow({
      code: 'SILK-01',
      name: 'Silk Sarees',
      locationCode: 'DAV',
      floorName: 'Ground Floor',
      departmentName: 'Sales',
    });
    const arrBuf = await workbook.xlsx.writeBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="bsc_textiles_sections_template.xlsx"');
    res.setHeader('Cache-Control', 'no-store');
    res.send(Buffer.from(arrBuf));
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to generate section template', message: err?.message });
  }
});

router.get('/export/xlsx', authorize('VIEW'), async (req: AuthRequest, res) => {
  try {
    const scopedLocId = getScopedLocationId(req.user, req.query.locationId);
    const where: any = {};
    if (scopedLocId) where.locationId = scopedLocId;
    const sections = await prisma.section.findMany({
      where,
      orderBy: { name: 'asc' },
      include: {
        location: { select: { code: true, name: true } },
        floor: { select: { name: true } },
        department: { select: { name: true } },
        _count: { select: { sellingPoints: true, employees: true } },
      },
    });
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Sections');
    sheet.columns = [
      { header: 'Section Code', key: 'code', width: 18 },
      { header: 'Section Name', key: 'name', width: 28 },
      { header: 'Location Code', key: 'locationCode', width: 16 },
      { header: 'Location Name', key: 'locationName', width: 22 },
      { header: 'Floor', key: 'floorName', width: 20 },
      { header: 'Department', key: 'departmentName', width: 22 },
      { header: 'Employees', key: 'employeesCount', width: 12 },
      { header: 'Selling Points', key: 'spCount', width: 14 },
    ];
    sheet.getRow(1).font = { bold: true };
    for (const s of sections) {
      sheet.addRow({
        code: s.code || '',
        name: s.name || '',
        locationCode: s.location?.code || '',
        locationName: s.location?.name || '',
        floorName: s.floor?.name || '',
        departmentName: s.department?.name || '',
        employeesCount: s._count?.employees ?? 0,
        spCount: s._count?.sellingPoints ?? 0,
      });
    }
    const arrBuf = await workbook.xlsx.writeBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="BSC_Textiles_Sections_${new Date().toISOString().slice(0, 10)}.xlsx"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(Buffer.from(arrBuf));
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to export sections', message: err?.message });
  }
});

router.post('/import/excel', authorize('ADD'), async (req: AuthRequest, res) => {
  try {
    const { fileName, fileBase64, csv } = req.body || {};
    if (!fileBase64 && !csv) {
      return res.status(400).json({ error: 'fileBase64 or csv is required' });
    }
    const name = String(fileName || 'sections.xlsx');
    const rawBuffer = fileBase64 ? Buffer.from(String(fileBase64), 'base64') : Buffer.from(String(csv), 'utf-8');
    const isExcel = /\.(xlsx|xls)$/i.test(name) || (rawBuffer.length > 4 && rawBuffer[0] === 0x50 && rawBuffer[1] === 0x4b);
    const csvText = isExcel ? await excelToCsv(rawBuffer) : rawBuffer.toString('utf-8');

    const rows = parseCsv(csvText).filter((r) => r.some((cell) => String(cell || '').trim() !== ''));
    if (rows.length < 2) {
      return res.status(400).json({ error: 'Section Excel file contains no data rows' });
    }

    const headers = rows[0].map((h) => String(h || '').trim().toLowerCase().replace(/[\s-]+/g, '_'));
    const idx = (names: string[]) => headers.findIndex((h) => names.includes(h));
    const codeIdx = idx(['section_code', 'code']);
    const nameIdx = idx(['section_name', 'name', 'section']);
    const locIdx = idx(['location_code', 'location', 'store', 'store_code', 'location_id']);
    const floorIdx = idx(['floor_name', 'floor', 'floor_id']);
    const deptIdx = idx(['department_name', 'department', 'department_code', 'dept', 'department_id']);

    if (nameIdx === -1) {
      return res.status(400).json({ error: 'Missing required column: section_name (or name)' });
    }

    const [locRows]: any = await pool.query(`SELECT id, code, name FROM location`);
    const [floorRows]: any = await pool.query(`SELECT id, name, locationId FROM floor`);
    const [deptRows]: any = await pool.query(`SELECT id, code, name, locationId FROM department`);

    let created = 0;
    let updated = 0;
    let skipped = 0;
    const errors: Array<{ row: number; message: string }> = [];

    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      const secName = String(row[nameIdx] || '').trim();
      if (!secName) {
        skipped++;
        continue;
      }
      const rawCode = codeIdx >= 0 ? String(row[codeIdx] || '').trim().toUpperCase() : '';
      const secCode = rawCode || secName.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20).toUpperCase();
      const rawLoc = locIdx >= 0 ? String(row[locIdx] || '').trim() : '';

      let loc = (locRows || []).find(
        (l: any) =>
          (rawLoc && (l.code?.toLowerCase() === rawLoc.toLowerCase() || l.name?.toLowerCase() === rawLoc.toLowerCase() || l.id === rawLoc)) ||
          (!rawLoc && req.user!.locationId && l.id === req.user!.locationId)
      );
      if (!loc && !rawLoc && (locRows || []).length === 1) {
        loc = locRows[0];
      }
      if (!loc) {
        errors.push({ row: i + 1, message: `Unknown location "${rawLoc || '(missing)'}"` });
        continue;
      }
      if (req.user!.role !== 'SUPER_ADMIN' && loc.id !== req.user!.locationId) {
        errors.push({ row: i + 1, message: `Access denied for location ${loc.code}` });
        continue;
      }

      const rawFloor = floorIdx >= 0 ? String(row[floorIdx] || '').trim() : '';
      let floor = (floorRows || []).find(
        (f: any) => f.locationId === loc.id && (!rawFloor || f.name?.toLowerCase() === rawFloor.toLowerCase() || f.id === rawFloor)
      );
      if (!floor) {
        floor = (floorRows || []).find((f: any) => f.locationId === loc.id);
      }

      const rawDept = deptIdx >= 0 ? String(row[deptIdx] || '').trim() : '';
      const dept = rawDept
        ? (deptRows || []).find(
            (d: any) =>
              d.locationId === loc.id &&
              (d.code?.toLowerCase() === rawDept.toLowerCase() || d.name?.toLowerCase() === rawDept.toLowerCase() || d.id === rawDept)
          )
        : null;

      try {
        const existing = await prisma.section.findUnique({
          where: { locationId_code: { locationId: loc.id, code: secCode } },
        });
        if (existing) {
          await prisma.section.update({
            where: { id: existing.id },
            data: {
              name: secName,
              floorId: floor?.id ?? existing.floorId,
              departmentId: dept?.id ?? existing.departmentId,
            },
          });
          updated++;
        } else {
          await prisma.section.create({
            data: {
              name: secName,
              code: secCode,
              locationId: loc.id,
              floorId: floor?.id || null,
              departmentId: dept?.id || null,
            },
          });
          created++;
        }
      } catch (rowErr: any) {
        errors.push({ row: i + 1, message: rowErr?.message || 'Failed to save section' });
      }
    }

    try {
      socketIO.emit('sections:synced', { created, updated, syncedAt: new Date().toISOString() });
    } catch {}

    res.json({
      total: rows.length - 1,
      created,
      updated,
      skipped,
      failed: errors.length,
      errors,
    });
  } catch (err: any) {
    console.error('Section Excel import error:', err);
    res.status(500).json({ error: 'Failed to import section Excel file', message: err?.message });
  }
});

router.get('/:id', authorize('VIEW'), async (req: AuthRequest, res) => {
  try {
    const section = await prisma.section.findUnique({
      where: { id: req.params.id },
      include: {
        floor: { select: { id: true, name: true } },
        department: { select: { id: true, name: true } },
        location: { select: { id: true, name: true, code: true } },
        supervisor: { select: { id: true, fullName: true, email: true } },
        sellingPoints: { where: { status: true } },
        employees: { where: { status: 'ACTIVE' } },
      },
    });
    
    if (!section) {
      return res.status(404).json({ error: 'Section not found' });
    }
    
    if (req.user!.role !== 'SUPER_ADMIN' && section.locationId !== req.user!.locationId) {
      return res.status(403).json({ error: 'Access denied' });
    }
    
    res.json(section);
  } catch (error) {
    console.error('Get section error:', error);
    res.status(500).json({ error: 'Failed to get section' });
  }
});

router.post('/', authorize('ADD'), validate(sectionSchema), async (req: AuthRequest, res) => {
  try {
    const { name, code, locationId, floorId, departmentId, supervisorId } = req.body;
    const resolvedLocId = await LocationResolverService.resolveLocationId(locationId || req.user!.locationId);
    const resolvedFloorId = await LocationResolverService.resolveFloorId(floorId, resolvedLocId);
    const resolvedDeptId = await LocationResolverService.resolveDepartmentId(departmentId, resolvedLocId);
    
    if (req.user!.role !== 'SUPER_ADMIN' && resolvedLocId !== req.user!.locationId) {
      return res.status(403).json({ error: 'Access denied' });
    }
    
    const existing = await prisma.section.findUnique({
      where: { locationId_code: { locationId: resolvedLocId, code } },
    });
    if (existing) {
      return res.status(400).json({ error: 'Section code already exists for this location' });
    }
    
    const section = await prisma.section.create({
      data: { name, code, locationId: resolvedLocId, floorId: resolvedFloorId, departmentId: resolvedDeptId, supervisorId: supervisorId || null },
    });
    
    res.status(201).json(section);
  } catch (error) {
    console.error('Create section error:', error);
    res.status(500).json({ error: 'Failed to create section' });
  }
});

router.put('/:id', authorize('EDIT'), validate(sectionSchema), async (req: AuthRequest, res) => {
  try {
    const { name, code, floorId, departmentId, supervisorId } = req.body;
    
    const existing = await prisma.section.findUnique({ where: { id: req.params.id } });
    if (!existing) {
      return res.status(404).json({ error: 'Section not found' });
    }
    
    if (req.user!.role !== 'SUPER_ADMIN' && existing.locationId !== req.user!.locationId) {
      return res.status(403).json({ error: 'Access denied' });
    }
    
    const section = await prisma.section.update({
      where: { id: req.params.id },
      data: { name, code, floorId, departmentId, supervisorId },
    });
    
    res.json(section);
  } catch (error) {
    console.error('Update section error:', error);
    res.status(500).json({ error: 'Failed to update section' });
  }
});

router.delete('/:id', authorize('DELETE'), async (req: AuthRequest, res) => {
  try {
    const existing = await prisma.section.findUnique({ where: { id: req.params.id } });
    if (!existing) {
      return res.status(404).json({ error: 'Section not found' });
    }
    
    if (req.user!.role !== 'SUPER_ADMIN' && existing.locationId !== req.user!.locationId) {
      return res.status(403).json({ error: 'Access denied' });
    }
    
    const [spCount, empCount] = await Promise.all([
      prisma.sellingPoint.count({ where: { sectionId: req.params.id } }),
      prisma.employee.count({ where: { sectionId: req.params.id } }),
    ]);
    
    if (spCount > 0 || empCount > 0) {
      return res.status(400).json({ error: 'Cannot delete section with existing selling points or employees' });
    }
    
    await prisma.section.delete({ where: { id: req.params.id } });
    res.json({ message: 'Section deleted successfully' });
  } catch (error) {
    console.error('Delete section error:', error);
    res.status(500).json({ error: 'Failed to delete section' });
  }
});

export default router;