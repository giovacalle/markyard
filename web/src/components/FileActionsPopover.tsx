import {
  Menu,
  MenuContent,
  type MenuController,
  type MenuFinalFocus,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@ui-sdk/react/menu";
import { type HTMLAttributes, useState } from "react";
import type { DriveNode } from "../api";
import { setNoteLocked, useNoteLocked } from "../lockedNotes";
import { CopyPathItem } from "./CopyPathItem";
import { FolderInputIcon, LockIcon, MoreHorizontalIcon, TrashIcon, UnlockIcon } from "./icons";
import {
  ACTIONS_MENU_CONTENT_CLASS,
  ACTIONS_MENU_TRIGGER_CLASS,
  MENU_ITEM_CLASS,
  MENU_ITEM_DESTRUCTIVE_CLASS,
  MENU_SEPARATOR_CLASS,
} from "./menuStyles";

/**
 * "Lock note" / "Unlock note" item inside the open menu content so closed tree rows never
 * subscribe to the locked-notes store.
 */
function LockNoteItem({ fileId }: { fileId: string }) {
  const locked = useNoteLocked(fileId);
  return (
    <MenuItem
      onSelect={() => {
        setNoteLocked(fileId, !locked);
      }}
      className={MENU_ITEM_CLASS}
    >
      {locked ? (
        <UnlockIcon className="size-3.5 text-neutral-500 dark:text-neutral-400" />
      ) : (
        <LockIcon className="size-3.5 text-neutral-500 dark:text-neutral-400" />
      )}
      <span>{locked ? "Unlock note" : "Lock note"}</span>
    </MenuItem>
  );
}

/** Pointer handlers that show a menu trigger's hover hint, such as the file tree's shared tooltip. */
export type TriggerHint = Pick<
  HTMLAttributes<HTMLElement>,
  "onPointerEnter" | "onPointerLeave" | "onPointerDown"
>;

export function FileActionsPopover({
  file,
  controller,
  finalFocus,
  open: controlledOpen,
  onOpenChange,
  onMove,
  onDelete,
  getPath,
  triggerHint,
}: {
  file: DriveNode;
  /** Lets the tree open this menu from a right-click with focus on its first item. */
  controller?: MenuController<HTMLElement>;
  /** Where focus goes on close; the ⋯ button by default. */
  finalFocus?: MenuFinalFocus;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onMove?: (file: DriveNode) => void;
  onDelete?: (file: DriveNode) => void;
  /** Root-relative path for "Copy path"; the row is hidden without it. */
  getPath?: () => string | null;
  /** Pointer handlers that show the ⋯ button's hover hint, such as the file tree's shared tooltip. */
  triggerHint?: TriggerHint;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = onOpenChange ?? setUncontrolledOpen;

  return (
    <Menu controller={controller} open={open} onOpenChange={(next) => setOpen(next)}>
      <MenuTrigger
        aria-label={`Actions for ${file.name}`}
        {...triggerHint}
        onKeyDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
        className={ACTIONS_MENU_TRIGGER_CLASS}
      >
        <MoreHorizontalIcon className="size-3.5" />
      </MenuTrigger>

      <MenuContent
        side="right"
        align="start"
        sideOffset={6}
        finalFocus={finalFocus}
        onKeyDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
        className={ACTIONS_MENU_CONTENT_CLASS}
      >
        {onMove && (
          <MenuItem
            onSelect={() => {
              onMove(file);
            }}
            className={MENU_ITEM_CLASS}
          >
            <FolderInputIcon className="size-3.5 text-neutral-500 dark:text-neutral-400" />
            <span>Move to…</span>
          </MenuItem>
        )}
        {getPath && <CopyPathItem getPath={getPath} onDone={() => setOpen(false)} />}
        <LockNoteItem fileId={file.id} />
        {onDelete && <MenuSeparator className={MENU_SEPARATOR_CLASS} />}
        {onDelete && (
          <MenuItem
            destructive
            onSelect={() => {
              onDelete(file);
            }}
            className={MENU_ITEM_DESTRUCTIVE_CLASS}
          >
            <TrashIcon className="size-3.5" />
            <span>Delete</span>
          </MenuItem>
        )}
      </MenuContent>
    </Menu>
  );
}
