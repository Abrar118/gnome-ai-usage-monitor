import GObject from 'gi://GObject';
import St from 'gi://St';
import Cairo from 'cairo';

const LEVEL_COLORS = {
    ok: [0x34 / 255, 0xd3 / 255, 0x99 / 255, 1.0],
    warn: [0xfb / 255, 0xbf / 255, 0x24 / 255, 1.0],
    crit: [0xf8 / 255, 0x71 / 255, 0x71 / 255, 1.0],
    muted: [0x94 / 255, 0xa3 / 255, 0xb8 / 255, 0.7],
};

const TRACK_COLOR = [1.0, 1.0, 1.0, 0.14];
const BAR_TRACK_COLOR = [1.0, 1.0, 1.0, 0.10];
const PACE_COLOR = [1.0, 1.0, 1.0, 0.55];

export const RingGauge = GObject.registerClass(
class RingGauge extends St.DrawingArea {
    _init(size = 14) {
        super._init({
            style_class: 'au-ring-gauge',
            width: size,
            height: size,
        });
        this._percent = 0;
        this._level = 'muted';
        this._strokeWidth = 2.2;
        this.connect('repaint', () => this._onRepaint());
    }

    setValue(percent, level = 'ok') {
        const clamped = Number.isFinite(percent)
            ? Math.max(0, Math.min(100, percent))
            : 0;
        const nextLevel = LEVEL_COLORS[level] ? level : 'muted';
        if (this._percent === clamped && this._level === nextLevel)
            return;
        this._percent = clamped;
        this._level = nextLevel;
        this.queue_repaint();
    }

    _onRepaint() {
        const cr = this.get_context();
        const [width, height] = this.get_surface_size();
        const cx = width / 2;
        const cy = height / 2;
        const radius = Math.max(2, Math.min(cx, cy) - this._strokeWidth / 2 - 0.5);

        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.setOperator(Cairo.Operator.OVER);

        cr.setLineWidth(this._strokeWidth);
        cr.setLineCap(Cairo.LineCap.ROUND);

        cr.setSourceRGBA(...TRACK_COLOR);
        cr.arc(cx, cy, radius, 0, 2 * Math.PI);
        cr.stroke();

        if (this._percent > 0) {
            const color = LEVEL_COLORS[this._level] ?? LEVEL_COLORS.ok;
            const startAngle = -Math.PI / 2;
            const sweep = (this._percent / 100) * 2 * Math.PI;
            cr.setSourceRGBA(...color);
            cr.arc(cx, cy, radius, startAngle, startAngle + sweep);
            cr.stroke();
        }

        cr.$dispose();
    }
});

function roundedRect(cr, x, y, w, h, r) {
    const radius = Math.min(r, w / 2, h / 2);
    if (w <= 0 || h <= 0)
        return;
    cr.newSubPath();
    cr.arc(x + w - radius, y + radius, radius, -Math.PI / 2, 0);
    cr.arc(x + w - radius, y + h - radius, radius, 0, Math.PI / 2);
    cr.arc(x + radius, y + h - radius, radius, Math.PI / 2, Math.PI);
    cr.arc(x + radius, y + radius, radius, Math.PI, (3 * Math.PI) / 2);
    cr.closePath();
}

export const BarGauge = GObject.registerClass(
class BarGauge extends St.DrawingArea {
    _init(height = 7) {
        super._init({
            style_class: 'au-bar-gauge',
            x_expand: true,
            height,
        });
        this._percent = 0;
        this._level = 'muted';
        this._pace = null;
        this.connect('repaint', () => this._onRepaint());
    }

    setValue(percent, level = 'ok', pace = null) {
        const clamped = Number.isFinite(percent)
            ? Math.max(0, Math.min(100, percent))
            : 0;
        const nextLevel = LEVEL_COLORS[level] ? level : 'muted';
        const nextPace = pace !== null && Number.isFinite(pace)
            ? Math.max(0, Math.min(100, pace))
            : null;
        if (this._percent === clamped && this._level === nextLevel && this._pace === nextPace)
            return;
        this._percent = clamped;
        this._level = nextLevel;
        this._pace = nextPace;
        this.queue_repaint();
    }

    _onRepaint() {
        const cr = this.get_context();
        const [width, height] = this.get_surface_size();
        const radius = height / 2;

        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.setOperator(Cairo.Operator.OVER);

        // Track pill
        cr.setSourceRGBA(...BAR_TRACK_COLOR);
        roundedRect(cr, 0, 0, width, height, radius);
        cr.fill();

        // Fill pill
        if (this._percent > 0) {
            const fillW = Math.max(height, (this._percent / 100) * width);
            const color = LEVEL_COLORS[this._level] ?? LEVEL_COLORS.ok;
            cr.setSourceRGBA(...color);
            roundedRect(cr, 0, 0, Math.min(width, fillW), height, radius);
            cr.fill();
        }

        // Subtle time-elapsed pace marker
        if (this._pace !== null && width > 12) {
            const px = Math.max(2, Math.min(width - 2, (this._pace / 100) * width));
            cr.setSourceRGBA(...PACE_COLOR);
            cr.setLineWidth(1.5);
            cr.moveTo(px, 0.5);
            cr.lineTo(px, height - 0.5);
            cr.stroke();
        }

        cr.$dispose();
    }
});
