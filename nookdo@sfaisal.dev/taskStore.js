// Nookdo — persistent task storage (~/.local/share/nookdo/tasks.json)

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

const FILE_VERSION = 1;

function newId() {
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function normalize(raw) {
    const now = Date.now();
    return {
        id: typeof raw.id === 'string' && raw.id ? raw.id : newId(),
        text: String(raw.text ?? '').slice(0, 500),
        done: Boolean(raw.done),
        priority: Math.min(3, Math.max(0, Number.parseInt(raw.priority, 10) || 0)),
        created: Number(raw.created) || now,
        completedAt: raw.done ? Number(raw.completedAt) || now : 0,
    };
}

export class TaskStore {
    constructor() {
        this._file = Gio.File.new_for_path(
            GLib.build_filenamev([GLib.get_user_data_dir(), 'nookdo', 'tasks.json']));
        this.tasks = [];
        this.loaded = false;
        this._saving = false;
        this._saveAgain = false;
        this._cancellable = new Gio.Cancellable();
    }

    get path() {
        return this._file.get_path();
    }

    /** Read tasks without blocking the shell. Resolves once `tasks` is ready. */
    load() {
        return new Promise(resolve => {
            this._file.load_contents_async(this._cancellable, (file, res) => {
                try {
                    const [, bytes] = file.load_contents_finish(res);
                    const data = JSON.parse(new TextDecoder().decode(bytes));
                    const list = Array.isArray(data) ? data : data?.tasks;
                    if (Array.isArray(list)) {
                        this.tasks = list
                            .filter(t => t && typeof t.text === 'string' && t.text.trim())
                            .map(normalize);
                    }
                } catch (e) {
                    if (!(e instanceof GLib.Error &&
                          (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND) ||
                           e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))))
                        console.warn(`[Nookdo] Could not read ${this.path}: ${e.message}`);
                }
                this.loaded = true;
                resolve();
            });
        });
    }

    /** Write tasks asynchronously; overlapping saves are coalesced into one follow-up write. */
    save() {
        if (!this.loaded)
            return;
        if (this._saving) {
            this._saveAgain = true;
            return;
        }
        this._saving = true;
        this._saveAgain = false;

        const json = JSON.stringify({version: FILE_VERSION, tasks: this.tasks}, null, 2);
        const bytes = new GLib.Bytes(new TextEncoder().encode(json));
        const write = () => {
            this._file.replace_contents_bytes_async(bytes, null, false,
                Gio.FileCreateFlags.REPLACE_DESTINATION, null, (file, res) => {
                    try {
                        file.replace_contents_finish(res);
                    } catch (e) {
                        console.error(`[Nookdo] Could not save tasks: ${e.message}`);
                    }
                    this._saving = false;
                    if (this._saveAgain)
                        this.save();
                });
        };

        // ~/.local/share always exists, so only our own folder may need creating.
        const dir = this._file.get_parent();
        dir.make_directory_async(GLib.PRIORITY_DEFAULT, null, (d, res) => {
            try {
                d.make_directory_finish(res);
            } catch (e) {
                if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS))
                    console.warn(`[Nookdo] Could not create ${d.get_path()}: ${e.message}`);
            }
            write();
        });
    }

    /** Stop any pending read. Pending writes are allowed to finish so no data is lost. */
    destroy() {
        this._cancellable.cancel();
        this._cancellable = null;
    }

    get(id) {
        return this.tasks.find(t => t.id === id) ?? null;
    }

    get total() {
        return this.tasks.length;
    }

    get doneCount() {
        return this.tasks.reduce((n, t) => n + (t.done ? 1 : 0), 0);
    }

    get pendingCount() {
        return this.total - this.doneCount;
    }

    add(text, priority = 0) {
        const task = normalize({text: text.trim(), priority, created: Date.now()});
        this.tasks.push(task);
        this.save();
        return task;
    }

    toggle(id) {
        const task = this.get(id);
        if (!task)
            return null;
        task.done = !task.done;
        task.completedAt = task.done ? Date.now() : 0;
        this.save();
        return task;
    }

    rename(id, text) {
        const task = this.get(id);
        if (!task || !text.trim())
            return null;
        task.text = text.trim().slice(0, 500);
        this.save();
        return task;
    }

    remove(id) {
        const idx = this.tasks.findIndex(t => t.id === id);
        if (idx < 0)
            return null;
        const [task] = this.tasks.splice(idx, 1);
        this.save();
        return task;
    }

    clearDone() {
        const removed = this.tasks.filter(t => t.done);
        if (removed.length) {
            this.tasks = this.tasks.filter(t => !t.done);
            this.save();
        }
        return removed;
    }

    restore(tasks) {
        for (const t of tasks) {
            if (!this.get(t.id))
                this.tasks.push(t);
        }
        this.save();
    }

    /**
     * Display order. Open tasks first (highest priority, then newest),
     * completed tasks after (most recently completed first).
     *
     * @param {boolean} doneToBottom keep completed tasks at the bottom
     */
    sorted(doneToBottom = true) {
        return [...this.tasks].sort((a, b) => {
            if (doneToBottom && a.done !== b.done)
                return a.done ? 1 : -1;
            if (doneToBottom && a.done && b.done)
                return b.completedAt - a.completedAt;
            if (a.priority !== b.priority)
                return b.priority - a.priority;
            return b.created - a.created;
        });
    }
}
