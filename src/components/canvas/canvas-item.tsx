"use client";

import { useRef, type FC, type MouseEvent, type PointerEvent, useState, useEffect, ChangeEvent } from 'react';
import { CanvasItemData, Point, TodoListItem, BoardSettings, TextAlign } from '@/lib/types';
import { cn } from '@/lib/utils';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Textarea } from '@/components/ui/textarea';
import { Input } from '@/components/ui/input';
import { Link, ArrowUp, Loader2 } from 'lucide-react'; // Changed Upload to ArrowUp
import TodoItem from '@/components/canvas/todo-item';
import { Separator } from '@/components/ui/separator';
import { Button } from '@/components/ui/button';

// --- Firebase Imports ---
import { storage } from '@/lib/firebase';
import { ref, uploadBytes, getDownloadURL } from 'firebase/storage';

interface CanvasItemProps {
  item: CanvasItemData;
  zoom: number;
  gridSize: number;
  snapToGrid?: boolean;
  onUpdate: (item: Partial<CanvasItemData> & { id: string }) => void;
  onClick: (event: MouseEvent) => void;
  onDoubleClick: () => void;
  onContextMenu: (event: MouseEvent) => void;
  isSelected: boolean;
  isEditing: boolean;
  onEditEnd: () => void;
  onTodoDragStart: (sourceListId: string, todo: TodoListItem) => void;
  onTodoDrop: (targetListId: string, targetTodoId?: string) => void;
  isDropTarget: boolean;
  onDragEnter: () => void;
  onDragLeave: () => void;
  settings: BoardSettings;
  onTextareaFocus?: (textarea: HTMLTextAreaElement) => void;
  isGuest: boolean;
}

const CanvasItem: FC<CanvasItemProps> = ({
  item,
  zoom,
  gridSize,
  snapToGrid,
  onUpdate,
  onClick,
  onDoubleClick,
  onContextMenu,
  isSelected,
  isEditing,
  onEditEnd,
  onTodoDragStart,
  onTodoDrop,
  isDropTarget,
  onDragEnter,
  onDragLeave,
  settings,
  onTextareaFocus,
  isGuest,
}) => {
  const dragStartPos = useRef<Point>({ x: 0, y: 0 });
  const itemStartPos = useRef<Point>({ x: 0, y: 0 });
  const resizeStartSize = useRef({ width: 0, height: 0 });

  // Touch-only gesture detection: long-press opens the context menu (no
  // right-click on touch), double-tap opens the editor (no native dblclick
  // event fires for touch). Tracked per-item since each CanvasItem owns its
  // own pointer lifecycle.
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressFiredRef = useRef(false);
  const lastPointerPosRef = useRef<Point>({ x: 0, y: 0 });
  const lastTapTimeRef = useRef(0);
  const LONG_PRESS_MS = 500;
  const MOVE_THRESHOLD_PX = 10;
  const DOUBLE_TAP_MS = 300;

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const cardTitleRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Auto-select text on edit
  useEffect(() => {
    if (isEditing) {
      // Small timeout to ensure DOM is ready and focus works
      const timer = setTimeout(() => {
        if (textareaRef.current) {
          textareaRef.current.focus();
          textareaRef.current.select();
        } else if (inputRef.current) {
          inputRef.current.focus();
          inputRef.current.select();
        } else if (cardTitleRef.current) {
          cardTitleRef.current.focus();
          const range = document.createRange();
          range.selectNodeContents(cardTitleRef.current);
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
        }
      }, 10);
      return () => clearTimeout(timer);
    }
  }, [isEditing]);

  // Loading state for upload
  const [isUploading, setIsUploading] = useState(false);

  const MIN_SIZE = 40;

  const snapValue = (value: number) => Math.round(value / gridSize) * gridSize;

  const handlePointerDown = (e: PointerEvent) => {
    if ((e.target as HTMLElement).closest('.no-drag, [data-no-drag="true"]')) {
      return;
    }

    e.stopPropagation();

    // A second finger landing mid-gesture shouldn't restart drag/long-press state.
    if (!e.isPrimary) return;

    dragStartPos.current = { x: e.clientX, y: e.clientY };
    lastPointerPosRef.current = { x: e.clientX, y: e.clientY };
    const isLeftClick = e.button === 0;
    const isTouch = e.pointerType === 'touch';

    if (isLeftClick && !(e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      itemStartPos.current = item.position;
      longPressFiredRef.current = false;

      const handlePointerMove = (moveEvent: globalThis.PointerEvent) => {
        lastPointerPosRef.current = { x: moveEvent.clientX, y: moveEvent.clientY };
        const dx = (moveEvent.clientX - dragStartPos.current.x) / zoom;
        const dy = (moveEvent.clientY - dragStartPos.current.y) / zoom;
        let newX = itemStartPos.current.x + dx;
        let newY = itemStartPos.current.y + dy;

        if (snapToGrid && !moveEvent.altKey) {
          newX = snapValue(newX);
          newY = snapValue(newY);
        }

        onUpdate({
          id: item.id, position: { x: newX, y: newY }
        });
      };

      // pointercancel fires alongside pointerup — the OS can cancel a touch
      // gesture mid-drag, and without it these listeners would never clean up.
      const handlePointerEnd = () => {
        window.removeEventListener('pointermove', handlePointerMove);
        window.removeEventListener('pointerup', handlePointerEnd);
        window.removeEventListener('pointercancel', handlePointerEnd);
        if (longPressTimerRef.current) {
          clearTimeout(longPressTimerRef.current);
          longPressTimerRef.current = null;
        }

        const moved = Math.hypot(
          lastPointerPosRef.current.x - dragStartPos.current.x,
          lastPointerPosRef.current.y - dragStartPos.current.y
        );
        if (isTouch && !longPressFiredRef.current && moved <= MOVE_THRESHOLD_PX) {
          const now = Date.now();
          if (now - lastTapTimeRef.current < DOUBLE_TAP_MS) {
            lastTapTimeRef.current = 0;
            onDoubleClick();
          } else {
            lastTapTimeRef.current = now;
          }
        }
      };

      window.addEventListener('pointermove', handlePointerMove);
      window.addEventListener('pointerup', handlePointerEnd);
      window.addEventListener('pointercancel', handlePointerEnd);

      if (isTouch) {
        longPressTimerRef.current = setTimeout(() => {
          const moved = Math.hypot(
            lastPointerPosRef.current.x - dragStartPos.current.x,
            lastPointerPosRef.current.y - dragStartPos.current.y
          );
          if (moved <= MOVE_THRESHOLD_PX) {
            longPressFiredRef.current = true;
            window.removeEventListener('pointermove', handlePointerMove);
            window.removeEventListener('pointerup', handlePointerEnd);
            window.removeEventListener('pointercancel', handlePointerEnd);
            onContextMenu({
              preventDefault: () => {},
              stopPropagation: () => {},
              clientX: dragStartPos.current.x,
              clientY: dragStartPos.current.y,
            } as unknown as MouseEvent);
          }
        }, LONG_PRESS_MS);
      }
    }
  };

  useEffect(() => {
    if (isEditing) {
      if ((item.type === 'text' || item.type === 'title') && textareaRef.current) {
        textareaRef.current.focus();
        textareaRef.current.select();
        onTextareaFocus?.(textareaRef.current);
      } else if (item.type === 'link' && inputRef.current) {
        inputRef.current.focus();
        inputRef.current.select();
      } else if ((item.type === 'board' || item.type === 'todo') && cardTitleRef.current) {
        cardTitleRef.current.focus();
        const range = document.createRange();
        const sel = window.getSelection();
        if (sel) {
          range.selectNodeContents(cardTitleRef.current);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }
    }
  }, [isEditing, item.type, onTextareaFocus]);

  const handleBlur = () => {
    onEditEnd();
  };

  const handleResizePointerDown = (e: PointerEvent, direction: string) => {
    e.stopPropagation();
    e.preventDefault();

    if (!e.isPrimary) return;

    dragStartPos.current = { x: e.clientX, y: e.clientY };
    resizeStartSize.current = {
      width: item.width,
      height: typeof item.height === 'number' ? item.height : MIN_SIZE
    };
    itemStartPos.current = item.position;

    // Calculate aspect ratio at start of resize
    const aspectRatio = resizeStartSize.current.width / resizeStartSize.current.height;

    const handlePointerMove = (moveEvent: globalThis.PointerEvent) => {
      const dx = (moveEvent.clientX - dragStartPos.current.x) / zoom;
      const dy = (moveEvent.clientY - dragStartPos.current.y) / zoom;
      const snapEnabled = !!snapToGrid && !moveEvent.altKey;

      const newUpdate: Partial<CanvasItemData> = {};

      if (item.type === 'image') {
        // --- Aspect Ratio Locked Resize for Images ---

        // We need to decide which dimension drives the resize.
        // For corner handles (ne, nw, se, sw) and side handles (e, w), let's prioritize width changes primarily,
        // unless it's strictly top/bottom handles (n, s) where we might prioritize height.
        // Actually, a common strategy is:
        // - N, S: Calculate height first, then width.
        // - E, W, Corners: Calculate width first, then height.

        let newWidth = resizeStartSize.current.width;
        let newHeight = resizeStartSize.current.height;
        let newX = itemStartPos.current.x;
        let newY = itemStartPos.current.y;

        // Check if we are resizing strictly vertically
        const isVerticalOnly = direction === 'n' || direction === 's';

        if (isVerticalOnly) {
          // Drive by height
          if (direction === 's') {
            newHeight = Math.max(MIN_SIZE, resizeStartSize.current.height + dy);
          } else if (direction === 'n') {
            newHeight = Math.max(MIN_SIZE, resizeStartSize.current.height - dy);
            // Verify if we hit min size, if so, we shouldn't move y more than allowed?
            // Actually, strict math is: dHeight = oldH - newH. newY = oldY + dHeight
            // But simpler: newY = oldY + (oldH - newH)
            // Let's rely on the calculated newHeight.
          }
          if (snapEnabled) {
            newHeight = Math.max(MIN_SIZE, snapValue(newHeight));
          }
          newWidth = newHeight * aspectRatio;

          // If 'n', we need to adjust Y based on the NEW height
          if (direction === 'n') {
            newY = itemStartPos.current.y + (resizeStartSize.current.height - newHeight);
          }
          // We might also want to center the width expansion if it's strictly vertical? 
          // Standard behavior usually expands from center or left. 
          // Let's keep it expanding from center for vertical handles?
          // OR: just expand to the right (simple) or keep center. 
          // Most editors: dragging N/S changes height, and width expands from center.
          // Let's try expanding width from center for better UX on N/S.
          if (isVerticalOnly) {
            newX = itemStartPos.current.x - (newWidth - resizeStartSize.current.width) / 2;
          }

        } else {
          // Drive by width (E, W, NE, NW, SE, SW)
          // Logic for E/W/Corners
          if (direction.includes('e')) {
            newWidth = Math.max(MIN_SIZE, resizeStartSize.current.width + dx);
          } else if (direction.includes('w')) {
            newWidth = Math.max(MIN_SIZE, resizeStartSize.current.width - dx);
          }

          // Check for NE/NW/SE/SW specific interactions where dy might be dominant?
          // Usually taking the larger delta or specific axis is better, but Width-driving is consistent.

          if (snapEnabled) {
            newWidth = Math.max(MIN_SIZE, snapValue(newWidth));
          }

          newHeight = newWidth / aspectRatio;

          // Adjust X if 'w' involved
          if (direction.includes('w')) {
            newX = itemStartPos.current.x + (resizeStartSize.current.width - newWidth);
          }

          // Adjust Y if 'n' involved (for corners)
          if (direction.includes('n')) {
            newY = itemStartPos.current.y + (resizeStartSize.current.height - newHeight);
          }
        }

        newUpdate.width = newWidth;
        newUpdate.height = newHeight;
        newUpdate.position = { x: newX, y: newY };

      } else {
        // --- Standard Free Resize for Other Items ---
        if (direction.includes('e')) {
          let newWidth = Math.max(MIN_SIZE, resizeStartSize.current.width + dx);
          if (snapEnabled) newWidth = Math.max(MIN_SIZE, snapValue(newWidth));
          newUpdate.width = newWidth;
        }
        if (direction.includes('w')) {
          let newWidth = Math.max(MIN_SIZE, resizeStartSize.current.width - dx);
          if (snapEnabled) newWidth = Math.max(MIN_SIZE, snapValue(newWidth));
          newUpdate.width = newWidth;
          newUpdate.position = { ...item.position, x: itemStartPos.current.x + (resizeStartSize.current.width - newWidth) };
        }
        if (direction.includes('s')) {
          // Link items usually don't have variable height in this implementation or should be careful
          if (item.type !== 'link') {
            let newHeight = Math.max(MIN_SIZE, resizeStartSize.current.height + dy);
            if (snapEnabled) newHeight = Math.max(MIN_SIZE, snapValue(newHeight));
            newUpdate.height = newHeight;
          }
        }
        if (direction.includes('n')) {
          if (item.type !== 'link') {
            let newHeight = Math.max(MIN_SIZE, resizeStartSize.current.height - dy);
            if (snapEnabled) newHeight = Math.max(MIN_SIZE, snapValue(newHeight));
            newUpdate.height = newHeight;
            newUpdate.position = { ...(newUpdate.position || item.position), y: itemStartPos.current.y + (resizeStartSize.current.height - newHeight) };
          }
        }
      }

      onUpdate({ id: item.id, ...newUpdate });
    };

    const handlePointerEnd = () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerEnd);
      window.removeEventListener('pointercancel', handlePointerEnd);
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerEnd);
    window.addEventListener('pointercancel', handlePointerEnd);
  }

  // --- Image Handling & Firebase Upload ---

  const handleImageUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    // Set loading state immediately
    setIsUploading(true);

    try {
      // 1. Get image dimensions for aspect ratio
      const localUrl = URL.createObjectURL(file);
      const img = new window.Image();

      let newHeight = item.height;
      let contentUrl = '';

      // Wrap image loading in a promise to ensure we have dimensions
      await new Promise<void>((resolve) => {
        img.onload = () => {
          const naturalWidth = img.width;
          const naturalHeight = img.height;
          const aspectRatio = naturalWidth / naturalHeight;
          newHeight = item.width / aspectRatio;
          // Clean up the blob URL since we don't need it anymore
          URL.revokeObjectURL(localUrl);
          resolve();
        };
        img.onerror = () => {
          URL.revokeObjectURL(localUrl);
          resolve();
        };
        img.src = localUrl;
      });

      if (isGuest) {
        // For guest users, convert file to Base64 
        contentUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onloadend = () => {
            resolve(reader.result as string);
          }
          reader.onerror = reject;
          reader.readAsDataURL(file);
        });

      } else {
        // 2. Upload to Firebase (Authenticated Users)
        const storageRef = ref(storage, `canvas-images/${item.id}/${Date.now()}_${file.name}`);
        const snapshot = await uploadBytes(storageRef, file);
        contentUrl = await getDownloadURL(snapshot.ref);
      }

      // 3. Update with the appropriate URL (Data URL or Firebase URL)
      // This persists the data
      onUpdate({
        id: item.id,
        content: contentUrl,
        width: item.width,
        height: newHeight
      });

    } catch (error) {
      console.error("Image upload/processing failed:", error);
      alert("Failed to process image. Please check your connection or try another file.");
    } finally {
      setIsUploading(false);
      // Reset file input
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const triggerImageUpload = () => {
    fileInputRef.current?.click();
  };

  // ----------------------------

  const cardStyle: React.CSSProperties = {};
  if (item.type !== 'image' && item.type !== 'title') {
    cardStyle.backgroundColor = `hsl(var(--card) / ${settings.defaultOpacity ?? 1})`;
    if ((settings.defaultBackgroundBlur ?? 0) > 0) {
      cardStyle.backdropFilter = `blur(${settings.defaultBackgroundBlur}px)`;
    }
  }
  if (item.backgroundColor) {
    cardStyle.backgroundColor = item.backgroundColor;
  }
  if (item.outlineColor) {
    cardStyle.borderColor = item.outlineColor;
    cardStyle.borderWidth = '2px';
    cardStyle.borderStyle = 'solid';
  }

  const handleTextChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    const newText = e.target.value;
    const newLines = newText.split('\n');
    const oldLines = item.content.split('\n');
    const oldAlignments = item.textAligns || [];

    let newAlignments: TextAlign[] = [];

    if (newLines.length > oldLines.length) {
      const cursorLine = newText.substring(0, e.target.selectionStart).split('\n').length - 1;
      const lastAlignment = oldAlignments[cursorLine - 1] || 'left';
      newAlignments = [
        ...oldAlignments.slice(0, cursorLine),
        lastAlignment,
        ...oldAlignments.slice(cursorLine)
      ];
    } else if (newLines.length < oldLines.length) {
      const cursorLine = newText.substring(0, e.target.selectionStart).split('\n').length - 1;
      newAlignments = [
        ...oldAlignments.slice(0, cursorLine + 1),
        ...oldAlignments.slice(cursorLine + 2)
      ];
    } else {
      newAlignments = oldAlignments;
    }

    onUpdate({ id: item.id, content: newText, textAligns: newAlignments });
  };

  const renderContent = () => {
    switch (item.type) {
      case 'text':
        const textStyle: React.CSSProperties = {
          fontSize: item.fontSize ? `${item.fontSize}px` : '1rem',
          fontWeight: item.fontWeight || 'normal',
          fontStyle: item.fontStyle || 'normal',
          textDecoration: item.textDecoration || 'none',
          color: item.color,
        };

        if (isEditing) {
          return (
            <Textarea
              ref={textareaRef}
              value={item.content}
              onChange={handleTextChange}
              onFocus={(e) => onTextareaFocus?.(e.target)}
              onBlur={handleBlur}
              className="w-full h-full bg-transparent border-0 resize-none focus:ring-0 focus-visible:ring-offset-0 focus-visible:ring-0"
              style={{ ...textStyle, textAlign: item.textAlign || 'left' }}
            />
          );
        }

        const lines = item.content.split('\n');
        const alignments = item.textAligns || [];

        return (
          <div className="w-full h-full p-4 whitespace-pre-wrap" style={textStyle}>
            {lines.map((line, index) => (
              <div key={index} style={{ textAlign: alignments[index] || item.textAlign || 'left' }}>
                {line || ' '}
              </div>
            ))}
          </div>
        );
      case 'image':
        return (
          <div
            className="relative w-full h-full group"
            onDoubleClick={(e) => {
              e.stopPropagation();
              triggerImageUpload();
            }}
          >
            {/* Loading Overlay */}
            {isUploading && (
              <div className="absolute inset-0 bg-black/50 flex items-center justify-center z-20 rounded-lg transition-all backdrop-blur-[2px]">
                <Loader2 className="w-10 h-10 text-white animate-spin" />
              </div>
            )}

            <img
              src={item.content || '/placeholder.png'}
              alt="Canvas Content"
              className="w-full h-full object-cover rounded-lg pointer-events-none select-none"
              draggable={false}
              style={{ width: '100%', height: '100%' }}
            />

            {/* Visual Button to Edit Image - UPDATED STYLE */}
            <div className={cn(
              "absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 opacity-0 transition-opacity duration-200 no-drag z-10",
              "group-hover:opacity-100"
            )}>
              <Button
                size="icon"
                disabled={isUploading}
                className="h-8 w-8 shadow-md bg-black hover:bg-black/80 text-white border border-white/20"
                onClick={(e) => {
                  e.stopPropagation();
                  triggerImageUpload();
                }}
              >
                <ArrowUp className="w-4 h-4" />
              </Button>
            </div>
          </div>
        );
      case 'board':
        return (
          <div
            className="w-full h-full flex items-center justify-center text-center"
          >
            <CardTitle
              ref={cardTitleRef}
              contentEditable={isEditing}
              suppressContentEditableWarning
              className={cn("outline-none rounded-sm px-1", isEditing && "ring-2 ring-primary no-drag")}
              onMouseDown={(e) => { if (isEditing) e.stopPropagation(); }}
              onDoubleClick={(e) => { if (isEditing) e.stopPropagation(); }}
              onBlur={(e) => {
                onUpdate({ id: item.id, content: e.currentTarget.textContent || '' });
                handleBlur();
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  e.currentTarget.blur();
                }
              }}
            >
              {item.content}
            </CardTitle>
          </div>
        );
      case 'link':
        const isValidUrl = item.content.startsWith('http://') || item.content.startsWith('https://');
        return isEditing ? (
          <div className="flex items-center w-full h-full p-2 gap-2">
            <Link className="w-5 h-5 text-muted-foreground shrink-0" />
            <Input
              ref={inputRef}
              value={item.content}
              onChange={(e) => onUpdate({ id: item.id, content: e.target.value })}
              onBlur={handleBlur}
              onKeyDown={(e) => { if (e.key === 'Enter') handleBlur(); }}
              className="w-full h-full bg-transparent border-0 focus:ring-0 focus-visible:ring-offset-0 focus-visible:ring-0 p-0 text-sm"
            />
          </div>
        ) : (
          <div className="flex items-center w-full h-full p-3 gap-3">
            <a
              href={isValidUrl ? item.content : `//${item.content}`}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center gap-3 group cursor-pointer"
              onClick={(e) => e.stopPropagation()}
            >
              <Link className="w-5 h-5 text-muted-foreground shrink-0" />
              <span className="truncate text-sm text-primary group-hover:underline">{item.content}</span>
            </a>
          </div>
        );
      case 'todo':
        return (
          <>
            <CardHeader className="py-3 px-4 shrink-0">
              <CardTitle
                ref={cardTitleRef}
                contentEditable={isEditing}
                suppressContentEditableWarning
                className={cn("outline-none rounded-sm px-1 text-lg", isEditing && "ring-2 ring-primary no-drag")}
                onBlur={(e) => {
                  onUpdate({ id: item.id, content: e.currentTarget.textContent || '' });
                  handleBlur();
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    e.currentTarget.blur();
                  }
                }}
              >
                {item.content}
              </CardTitle>
            </CardHeader>
            <Separator />
            <CardContent className="p-3 flex-1 overflow-hidden flex flex-col"
              onDragOver={(e) => {
                onDragEnter();
                e.preventDefault();
                e.stopPropagation();
              }}
              onDragLeave={(e) => {
                onDragLeave();
                e.stopPropagation();
              }}
              onDrop={(e) => {
                onTodoDrop(item.id);
                e.preventDefault();
                e.stopPropagation();
              }}
            >
              <TodoItem
                item={item}
                onUpdate={onUpdate}
                onDragStart={onTodoDragStart}
                onDrop={onTodoDrop}
                settings={settings}
              />
            </CardContent>
          </>
        );
      case 'title':
        const titleStyle: React.CSSProperties = {
          fontSize: item.fontSize ? `${item.fontSize}px` : '48px',
          fontWeight: item.fontWeight || 'bold',
          fontStyle: item.fontStyle || 'normal',
          textDecoration: item.textDecoration || 'none',
          textShadow: item.titleShadow ? '4px 4px 0px rgba(0,0,0,0.5)' : 'none',
          WebkitTextStroke: item.titleOutline ? '2px rgba(0,0,0,0.5)' : '0px transparent', // Use 0px transparent instead of none to maybe help reset? Or just 0px.
          paintOrder: 'stroke fill',
          color: item.color || 'white',
          lineHeight: 1.1,
        };

        if (isEditing) {
          return (
            <Textarea
              ref={textareaRef}
              value={item.content}
              onChange={(e) => onUpdate({ id: item.id, content: e.target.value })}
              onBlur={handleBlur}
              className="w-full h-full bg-transparent border-0 resize-none focus:ring-0 focus-visible:ring-offset-0 focus-visible:ring-0 p-0 overflow-hidden"
              style={{ ...titleStyle, textAlign: item.textAlign || 'center' }}
            />
          );
        }

        return (
          <div className="w-full h-full flex items-center justify-center p-2 whitespace-pre-wrap" style={{ ...titleStyle, textAlign: item.textAlign || 'center' }}>
            {item.content}
          </div>
        );
      case 'note':
        // Safe preview of note content with title header
        return (
          <>
            <CardHeader className="py-3 px-4 shrink-0">
              <CardTitle
                ref={cardTitleRef}
                contentEditable={isEditing}
                suppressContentEditableWarning
                className={cn("outline-none rounded-sm px-1 text-lg truncate", isEditing && "ring-2 ring-primary no-drag overflow-visible text-clip")}
                onMouseDown={(e) => {
                  if (isEditing) e.stopPropagation();
                  // Don't propagate double click on header to avoid closing/reopening? 
                  // Actually double click on header should probably just do nothing if already editing
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  // If we double click the title, we probably want to open the FULL editor, 
                  // but currently we are in inline edit mode. 
                  // User "edit the title of the note" on add.
                  // Double clicking usually toggles editing. 
                  if (!isEditing) onDoubleClick();
                }}
                onBlur={(e) => {
                  const newTitle = e.currentTarget.textContent || 'Untitled Note';
                  if (newTitle !== item.noteTitle) {
                    onUpdate({ id: item.id, noteTitle: newTitle });
                  }
                  // We don't call handleBlur() here because that clears editing mode?
                  // Yes, usually handleBlur() calls onEditEnd().
                  onEditEnd();
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    e.currentTarget.blur();
                  }
                }}
              >
                {item.noteTitle || 'Untitled Note'}
              </CardTitle>
            </CardHeader>
            <Separator />
            <CardContent
              className="flex-1 overflow-hidden p-4 relative pointer-events-none select-none"
              // On double click content, open full editor
              onDoubleClick={(e) => {
                e.stopPropagation();
                onDoubleClick();
              }}
            >
              <div
                className="prose prose-sm dark:prose-invert max-w-none prose-p:my-1 prose-headings:my-2"
                dangerouslySetInnerHTML={{ __html: item.content }}
              />
              {/* Gradient overlay to indicate scroll/infinity */}
              <div className="absolute bottom-0 left-0 right-0 h-8 bg-gradient-to-t from-card to-transparent" />
            </CardContent>
          </>
        );
      default:
        return null;
    }
  };

  return (
    <div
      data-item-id={item.id}
      style={{
        position: 'absolute',
        left: item.position.x,
        top: item.position.y,
        width: item.width,
        height: item.height,
        transformOrigin: 'top left',
        touchAction: 'none',
      }}
      className={cn(
        'cursor-grab active:cursor-grabbing transition-shadow duration-200 rounded-lg',
        isSelected && !isDropTarget && 'ring-2 ring-primary ring-offset-2 ring-offset-background shadow-2xl',
        isDropTarget && 'ring-2 ring-primary ring-offset-2 ring-offset-background shadow-2xl',
        !isSelected && 'hover:shadow-xl'
      )}
      onPointerDown={handlePointerDown}
      onClick={(e) => {
        // A long-press on touch already opened the context menu for this
        // gesture; don't also let the browser's synthesized tap-click select it.
        if (longPressFiredRef.current) {
          longPressFiredRef.current = false;
          return;
        }
        onClick(e);
      }}
      onDoubleClick={(e) => { e.stopPropagation(); onDoubleClick() }}
      onContextMenu={onContextMenu}
    >
      <Card
        style={cardStyle}
        className={cn(
          "w-full h-full overflow-hidden transition-colors duration-200 rounded-lg shadow-md flex flex-col",
          item.type === 'image' && 'p-0 border-0',
          item.type === 'title' && 'bg-transparent border-none shadow-none',
          item.type === 'note' && 'bg-card text-card-foreground',
        )}
      >
        {renderContent()}
      </Card>

      {isSelected && (
        <>
          <div onPointerDown={(e) => handleResizePointerDown(e, 'n')} style={{ touchAction: 'none' }} className="absolute -top-1 left-1/2 -translate-x-1/2 h-2 w-full cursor-n-resize no-drag" />
          <div onPointerDown={(e) => handleResizePointerDown(e, 's')} style={{ touchAction: 'none' }} className="absolute -bottom-1 left-1/2 -translate-x-1/2 h-2 w-full cursor-s-resize no-drag" />
          <div onPointerDown={(e) => handleResizePointerDown(e, 'w')} style={{ touchAction: 'none' }} className="absolute -left-1 top-1/2 -translate-y-1/2 w-2 h-full cursor-w-resize no-drag" />
          <div onPointerDown={(e) => handleResizePointerDown(e, 'e')} style={{ touchAction: 'none' }} className="absolute -right-1 top-1/2 -translate-y-1/2 w-2 h-full cursor-e-resize no-drag" />
          <div onPointerDown={(e) => handleResizePointerDown(e, 'nw')} style={{ touchAction: 'none' }} className="absolute -top-1 -left-1 w-4 h-4 cursor-nw-resize no-drag rounded-full border-2 border-primary bg-background" />
          <div onPointerDown={(e) => handleResizePointerDown(e, 'ne')} style={{ touchAction: 'none' }} className="absolute -top-1 -right-1 w-4 h-4 cursor-ne-resize no-drag rounded-full border-2 border-primary bg-background" />
          <div onPointerDown={(e) => handleResizePointerDown(e, 'sw')} style={{ touchAction: 'none' }} className="absolute -bottom-1 -left-1 w-4 h-4 cursor-sw-resize no-drag rounded-full border-2 border-primary bg-background" />
          <div onPointerDown={(e) => handleResizePointerDown(e, 'se')} style={{ touchAction: 'none' }} className="absolute -bottom-1 -right-1 w-4 h-4 cursor-se-resize no-drag rounded-full border-2 border-primary bg-background" />
        </>
      )}

      <input
        type="file"
        ref={fileInputRef}
        onChange={handleImageUpload}
        accept="image/*"
        className="hidden"
      />
    </div>
  );
};

export default CanvasItem;
