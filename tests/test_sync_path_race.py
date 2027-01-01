import os

import pytest

import selfgraph.runtime as runtime


@pytest.mark.parametrize("phase", ["file", "parent", "opened-parent", "verified-parent"])
def test_folder_sync_never_reads_a_path_replaced_after_validation(tmp_path, monkeypatch, phase):
    root = tmp_path / "project"
    notes = root / "notes"
    notes.mkdir(parents=True)
    text = "inside\r\n" + "é" * 40000
    (notes / "note-é.md").write_bytes(text.encode())
    outside = tmp_path / "project-outside"
    outside.mkdir()
    (outside / "note-é.md").write_text("OUTSIDE_SENTINEL")
    (root / "link.md").symlink_to(notes / "note-é.md")
    (root / "outside.md").symlink_to(outside / "note-é.md")
    inside = os.path.realpath(root)
    assert runtime._source_text(root, "link.md", inside) == (text, None)
    assert runtime._source_text(root, "link.md", None) == (text, None)
    assert runtime._source_text(root, "outside.md", inside)[0] is None
    realpath, open_file = os.path.realpath, os.open
    swapped = False
    descriptors = []

    def swap():
        nonlocal swapped
        swapped = True
        if phase == "file":
            (notes / "note-é.md").unlink()
            (notes / "note-é.md").symlink_to(outside / "note-é.md")
        else:
            try:
                notes.rename(root / "old-notes")
            except PermissionError:
                if phase not in ("opened-parent", "verified-parent"):
                    raise
                return
            notes.symlink_to(outside, target_is_directory=True)

    def resolve(path, *args, **kwargs):
        resolved = realpath(path, *args, **kwargs)
        if os.fspath(path) == os.fspath(notes / "note-é.md") and phase in ("file", "parent") and not swapped:
            swap()
        return resolved

    def opened(path, *args, **kwargs):
        fd = open_file(path, *args, **kwargs)
        descriptors.append(fd)
        if phase == "opened-parent":
            swap()
        return fd

    if phase == "verified-parent":
        opened_path = runtime._opened_path

        def verified(fd):
            path = opened_path(fd)
            swap()
            return path

        monkeypatch.setattr(runtime, "_opened_path", verified)
    monkeypatch.setattr(os.path, "realpath", resolve)
    monkeypatch.setattr(os, "open", opened)
    read, reason = runtime._source_text(root, "notes/note-é.md", inside)
    assert swapped
    if phase in ("opened-parent", "verified-parent"):
        assert (read, reason) == (text, None)
    else:
        assert read is None and reason is not None
    for fd in descriptors:
        with pytest.raises(OSError):
            os.fstat(fd)


def test_folder_sync_closes_the_file_when_descriptor_verification_fails(tmp_path, monkeypatch):
    source = tmp_path / "note.md"
    source.write_text("inside")
    descriptors = []

    def refused(fd):
        descriptors.append(fd)
        raise OSError("descriptor path unavailable")

    monkeypatch.setattr(runtime, "_opened_path", refused)
    assert runtime._source_text(tmp_path, "note.md", os.path.realpath(tmp_path)) == (None, "it cannot be read")
    assert len(descriptors) == 1
    with pytest.raises(OSError):
        os.fstat(descriptors[0])


@pytest.mark.skipif(os.name != "nt", reason="Windows path comparison")
def test_folder_sync_keeps_distinct_unicode_directories_outside(tmp_path):
    root = tmp_path / "İ"
    outside = tmp_path / "i\u0307"
    root.mkdir()
    outside.mkdir()
    (outside / "note.md").write_text("OUTSIDE_SENTINEL")
    (root / "link.md").symlink_to(outside / "note.md")
    assert not root.samefile(outside)
    text, reason = runtime._source_text(root, "link.md", os.path.realpath(root))
    assert text is None and reason is not None
