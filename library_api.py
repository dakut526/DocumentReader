"""Authenticated, local HTTP handlers for the PDF collection."""
import json
import os
import threading
from urllib.parse import urlsplit, parse_qs

from library_store import LibraryStore


class LibraryAPI:
    def __init__(self, directory, template, testing=False):
        self.store = LibraryStore(directory, template)
        self.lock = threading.RLock()
        self.testing = testing

    def handle(self, handler, length):
        url = urlsplit(handler.path)
        action = url.path.removeprefix('/library/')
        try:
            with self.lock:
                if action == 'import':
                    if not 0 < length <= 512 * 1024**2:
                        raise ValueError('请导入不超过 512 MB 的非空 PDF。')
                    args = parse_qs(url.query, keep_blank_values=True, max_num_fields=3)
                    handler.connection.settimeout(60)
                    path = self.store.import_pdf(args['parent'][0], args['name'][0], handler.rfile, length)
                    data = {'path': path}
                else:
                    limit = 512 * 1024 if action == 'mark' else 65536
                    if not 0 < length <= limit:
                        raise ValueError('文库请求长度有误。')
                    handler.connection.settimeout(15)
                    args = json.loads(handler.rfile.read(length))
                    if not isinstance(args, dict) or not all(
                        isinstance(v, str) or (action == 'mark' and k == 'mark' and isinstance(v, dict))
                        for k, v in args.items()
                    ):
                        raise ValueError('请求参数无效。')
                    data = self.dispatch(action, args)
            if isinstance(data, bytes):
                return handler.reply(data, 'application/pdf')
            return handler.reply(data)
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
            return
        except (ValueError, KeyError, IndexError) as exc:
            error = str(exc) if isinstance(exc, ValueError) else '缺少文库参数。'
        except FileNotFoundError:
            error = '文件已被移动或删除，请刷新文库。'
        except FileExistsError:
            error = '已存在同名文件或文件夹，请换一个名称。'
        except PermissionError:
            error = '无法访问，请检查文件是否被其他程序占用或设置了只读权限。'
        except OSError as exc:
            error = '磁盘空间不足。' if exc.errno == 28 else '文件操作失败，请检查路径长度、磁盘空间及读写权限。'
        handler.reply({'error': error}, status=400)

    def dispatch(self, action, a):
        lib = self.store
        if action == 'list':
            return lib.snapshot()
        if action == 'pdf':
            return lib.read_pdf(a['path'])
        if action == 'annotations':
            return {'marks': lib.annotations(a['path'], a['id'])}
        if action == 'mark':
            return {'marks': lib.mark(a['path'], a['id'], a['mark'])}
        if action == 'unmark':
            return {'marks': lib.unmark(a['path'], a['id'], a['markId'])}
        if action == 'mkdir':
            return {'path': lib.mkdir(a['parent'], a['name'])}
        if action == 'rename':
            return {'path': lib.rename(a['path'], a['name'])}
        if action == 'display-name':
            return {'path': lib.rename(a['path'], a['name'], a['id'])}
        if action == 'move':
            return {'path': lib.move(a['path'], a['parent'])}
        if action == 'preview':
            return lib.preview_delete(a['path'])
        if action == 'delete':
            lib.delete(a['path'], a['token'])
            return {}
        if action == 'show':
            folder = lib.folder_path(a['path'])
            if not self.testing:
                os.startfile(str(folder), 'explore')
            return {}
        raise ValueError('未知的文库操作。')

