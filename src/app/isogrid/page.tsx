
"use client";

import { useState, useRef, useEffect, useCallback, type MouseEvent, type PointerEvent, DragEvent, ChangeEvent } from 'react';
import { useRouter } from 'next/navigation';
import {
  CanvasItemData,
  Point,
  ViewState,
  ArrowData,
  CanvasItemType,
  Board,
  BoardSettings,
  AnyCanvasItem,
  TodoListItem,
} from '@/lib/types';
import { cn } from '@/lib/utils';
import { PlaceHolderImages } from '@/lib/placeholder-images';
import CanvasItem from '@/components/canvas/canvas-item';
import ContextMenu from '@/components/canvas/context-menu';
import SettingsPopover from '@/components/canvas/settings-popover';
import { useToast } from '@/hooks/use-toast';
import { ChevronRight, Home, Cog, Loader2, MousePointerClick } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import SelectionBox from '@/components/canvas/selection-box';
import InteractiveArrow from '@/components/canvas/interactive-arrow';
import { Input } from '@/components/ui/input';
import FormattingToolbar from '@/components/canvas/formatting-toolbar';
import { auth, storage, getUserRootBoardId, bulkSetBoardItems, bulkSetBoardArrows } from '@/lib/firebase';
import { signOut, onAuthStateChanged, type User } from 'firebase/auth';
import { ref, uploadBytes, getDownloadURL } from 'firebase/storage';
import { nanoid } from 'nanoid';
import { base64ToBlob, hexToRgba } from '@/lib/utils';
import dynamic from 'next/dynamic';
import MoveToBoardDialog from '@/components/canvas/move-to-board-dialog';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

const NoteEditor = dynamic(() => import('@/components/canvas/note-editor'), { ssr: false });

const INITIAL_ITEMS: CanvasItemData[] = [];

const INITIAL_ARROWS: ArrowData[] = [];

const INITIAL_SETTINGS: BoardSettings = {
  accentColor: '72 56% 63%',
  showGrid: true,
  gridStyle: 'dots',
  gridOpacity: 0.5,
  snapToGrid: false,
  vignetteIntensity: 0.5,
  defaultOpacity: 1,
  defaultBackgroundBlur: 0
};

const ROOT_BOARD: Board = { id: 'root', name: 'Home' };

const GRID_SIZE = 40;

// Touch-only gesture tuning: long-press opens the context menu (no right-click
// on touch), and a press that moves past this threshold is a drag, not a tap.
const LONG_PRESS_MS = 500;
const LONG_PRESS_MOVE_PX = 10;

type HistoryState = {
  items: CanvasItemData[];
  arrows: ArrowData[];
  settings: BoardSettings;
};

type ArrowDrawingState = {
  isDrawing: boolean;
  startPoint: Point | null;
}

type DraggedTodoInfo = {
  sourceListId: string;
  todo: TodoListItem;
};


export default function IsogridPage() {
  const [items, setItems] = useState<CanvasItemData[]>(INITIAL_ITEMS);
  const [arrows, setArrows] = useState<ArrowData[]>(INITIAL_ARROWS);
  const [boardStack, setBoardStack] = useState<Board[]>([ROOT_BOARD]);

  const [history, setHistory] = useState<HistoryState[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number>(-1);

  const [settings, setSettings] = useState<BoardSettings>(INITIAL_SETTINGS);

  const [viewState, setViewState] = useState<ViewState>({ zoom: 1, pan: { x: 0, y: 0 } });
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; show: boolean; itemId?: string }>({ x: 0, y: 0, show: false });
  const [arrowDrawingState, setArrowDrawingState] = useState<ArrowDrawingState>({ isDrawing: false, startPoint: null });
  const [previewArrow, setPreviewArrow] = useState<ArrowData | null>(null);

  const [selectionBox, setSelectionBox] = useState<{ start: Point; end: Point; visible: boolean } | null>(null);
  const [selectedItemIds, setSelectedItemIds] = useState<string[]>([]);
  const [selectedArrowIds, setSelectedArrowIds] = useState<string[]>([]);
  // Touch has no ctrl/cmd key, so there's no modifier-click to add to a
  // selection — this toggle makes plain taps add/remove instead of replace.
  const [multiSelectMode, setMultiSelectMode] = useState(false);

  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [editingBoardId, setEditingBoardId] = useState<string | null>(null);
  const [activeTextarea, setActiveTextarea] = useState<HTMLTextAreaElement | null>(null);


  const [draggedTodo, setDraggedTodo] = useState<DraggedTodoInfo | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const [moveDialog, setMoveDialog] = useState<{ show: boolean; itemId: string | null }>({ show: false, itemId: null });
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);

  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isGuest, setIsGuest] = useState(false);

  const canvasRef = useRef<HTMLDivElement>(null);
  const isPanning = useRef(false);
  const lastPanPoint = useRef<Point>({ x: 0, y: 0 });
  const rightClickDragInfo = useRef<{ isDragging: boolean; itemId?: string }>({ isDragging: false });
  const importInputRef = useRef<HTMLInputElement>(null);

  // Multi-touch gesture state: which pointers are currently down, and (once a
  // second one lands) the pinch-zoom/two-finger-pan anchor established at that
  // moment.
  const activePointersRef = useRef<Map<number, Point>>(new Map());
  const pinchStateRef = useRef<{ initialDistance: number; initialZoom: number; initialCanvasAnchor: Point } | null>(null);
  // Long-press-to-open-context-menu state for taps starting on empty canvas
  // (per-item long-press is handled inside CanvasItem itself).
  const backdropLongPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const backdropLongPressFiredRef = useRef(false);
  const backdropPointerDownPosRef = useRef<Point>({ x: 0, y: 0 });
  const backdropLastPointerPosRef = useRef<Point>({ x: 0, y: 0 });

  const { toast } = useToast();
  const router = useRouter();

  const currentBoard = boardStack[boardStack.length - 1];
  const currentBoardId = currentBoard.id === 'root' ? null : currentBoard.id;

  const { showGrid = true, gridStyle = 'dots', gridOpacity = 0.5, gridColor, gridThickness = 1, snapToGrid = false, accentColor, vignetteIntensity = 0.5, canvasBackgroundColor } = settings;

  // --- Data Persistence ---
  useEffect(() => {
    // Safety timeout in case auth hangs
    const timeoutId = setTimeout(() => {
      console.warn("Auth check timed out, forcing guest mode");
      setIsGuest(true);
      setIsLoading(false);
      toast({
        title: "Connection slow",
        description: "Loading in guest mode. Your data will sync when connection improves.",
        duration: 5000,
      });
    }, 5000);

    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      clearTimeout(timeoutId);
      try {
        if (user && user.emailVerified) {
          // Authenticated users live on the new per-board model at /isogrid/{boardId}.
          // Resolve (and migrate, on first login) their personal root board, merge in
          // any pre-login guest edits, then hand off to that route.
          const rootBoardId = await getUserRootBoardId(user.uid, user.email ?? '', user.displayName ?? '');

          const guestDataString = localStorage.getItem('isogrid-guest-data');
          if (guestDataString) {
            try {
              const guestData = JSON.parse(guestDataString);

              // Migrate local images to Firebase Storage
              const migratedItems = await Promise.all((guestData.items || []).map(async (item: CanvasItemData) => {
                if (item.type === 'image' && item.content?.startsWith('data:image')) {
                  try {
                    const mimeType = item.content.split(';')[0].split(':')[1];
                    const blob = base64ToBlob(item.content, mimeType);
                    const storageRef = ref(storage, `canvas-images/${item.id}/${Date.now()}_migrated`);
                    const snapshot = await uploadBytes(storageRef, blob);
                    const downloadURL = await getDownloadURL(snapshot.ref);
                    return { ...item, content: downloadURL };
                  } catch (error) {
                    console.error("Failed to migrate image for item", item.id, error);
                    return item; // Keep local data if upload fails
                  }
                }
                return item;
              }));

              await bulkSetBoardItems(rootBoardId, migratedItems, user.uid);
              await bulkSetBoardArrows(rootBoardId, guestData.arrows || [], user.uid);

              localStorage.removeItem('isogrid-guest-data');
              toast({ title: "Guest data migrated successfully!" });
            } catch (e) {
              console.error("Error migrating guest data:", e);
            }
          }

          router.replace(`/isogrid/${rootBoardId}`);
          return;
        } else {
          // Guest Mode
          setIsGuest(true);
          const guestDataString = localStorage.getItem('isogrid-guest-data');
          if (guestDataString) {
            try {
              const guestData = JSON.parse(guestDataString);
              setItems(guestData.items || []);
              setArrows(guestData.arrows || []);
              setSettings(guestData.settings || INITIAL_SETTINGS);
              setHistory([{ items: guestData.items || [], arrows: guestData.arrows || [], settings: guestData.settings || INITIAL_SETTINGS }]);
              setHistoryIndex(0);
            } catch (e) {
              console.error("Error loading guest data:", e);
            }
          }
        }
      } catch (error) {
        console.error("Error in auth state change:", error);
        toast({
          variant: "destructive",
          title: "Error loading data",
          description: "Please try refreshing the page."
        });
      } finally {
        setIsLoading(false);
      }
    });
    return () => unsubscribe();
  }, [router, toast]);

  const useDebouncedEffect = (effect: () => void, deps: any[], delay: number) => {
    useEffect(() => {
      const handler = setTimeout(() => effect(), delay);
      return () => clearTimeout(handler);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [...(deps || []), delay]);
  };

  // Track last-saved hash to skip redundant Firestore writes
  const lastSavedHashRef = useRef<string>('');

  useDebouncedEffect(() => {
    // Authenticated users are redirected to /isogrid/{boardId} before they can edit
    // anything here, so this page only ever needs to persist guest (localStorage) state.
    if (!isLoading && isGuest) {
      const stateSnapshot = JSON.stringify({ items, arrows, settings });
      const hash = `${stateSnapshot.length}:${stateSnapshot.slice(-64)}`;
      if (hash === lastSavedHashRef.current) return; // nothing changed
      lastSavedHashRef.current = hash;
      localStorage.setItem('isogrid-guest-data', stateSnapshot);
    }
  }, [items, arrows, settings, isLoading, isGuest], 1000);

  // --- END Data Persistence ---

  const updateState = (
    newItems: CanvasItemData[] | ((prev: CanvasItemData[]) => CanvasItemData[]),
    newArrows: ArrowData[] | ((prev: ArrowData[]) => ArrowData[]),
    newSettings?: BoardSettings | ((prev: BoardSettings) => BoardSettings),
  ) => {
    const updatedItems = typeof newItems === 'function' ? newItems(items) : newItems;
    const updatedArrows = typeof newArrows === 'function' ? newArrows(arrows) : newArrows;
    const updatedSettings = newSettings ? (typeof newSettings === 'function' ? newSettings(settings) : newSettings) : settings;

    const newHistoryEntry = { items: updatedItems, arrows: updatedArrows, settings: updatedSettings };
    const newHistory = [...history.slice(0, historyIndex + 1), newHistoryEntry];

    setHistory(newHistory);
    setHistoryIndex(newHistory.length - 1);

    setItems(updatedItems);
    setArrows(updatedArrows);
    setSettings(updatedSettings);
  };

  const undo = useCallback(() => {
    if (historyIndex > 0) {
      const newIndex = historyIndex - 1;
      setHistoryIndex(newIndex);
      const previousState = history[newIndex];
      setItems(previousState.items);
      setArrows(previousState.arrows);
      setSettings(previousState.settings);
    }
  }, [history, historyIndex]);

  const redo = useCallback(() => {
    if (historyIndex < history.length - 1) {
      const newIndex = historyIndex + 1;
      setHistoryIndex(newIndex);
      const nextState = history[newIndex];
      setItems(nextState.items);
      setArrows(nextState.arrows);
      setSettings(nextState.settings);
    }
  }, [history, historyIndex]);

  const filteredItems = items.filter(item => item.parentId === currentBoardId);
  const filteredArrows = arrows.filter(arrow => arrow.parentId === currentBoardId);
  const allCanvasItems: AnyCanvasItem[] = [...filteredItems, ...filteredArrows];

  const screenToCanvas = useCallback((screenPoint: Point): Point => {
    if (!canvasRef.current) return screenPoint;
    const rect = canvasRef.current.getBoundingClientRect();
    return {
      x: (screenPoint.x - rect.left - viewState.pan.x) / viewState.zoom,
      y: (screenPoint.y - rect.top - viewState.pan.y) / viewState.zoom,
    };
  }, [viewState]);

  const handleZoom = (newZoom: number) => {
    if (!canvasRef.current) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const clampedZoom = Math.max(0.5, Math.min(3, newZoom));

    // Zoom towards the center of the canvas viewport
    const viewportCenter = { x: rect.width / 2, y: rect.height / 2 };

    const mouseOnCanvasBeforeZoom = {
      x: (viewportCenter.x - viewState.pan.x) / viewState.zoom,
      y: (viewportCenter.y - viewState.pan.y) / viewState.zoom,
    };

    const newPan = {
      x: viewportCenter.x - mouseOnCanvasBeforeZoom.x * clampedZoom,
      y: viewportCenter.y - mouseOnCanvasBeforeZoom.y * clampedZoom,
    };

    setViewState({ zoom: clampedZoom, pan: newPan });
  };

  const handleWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    // Check if the wheel event is happening inside a ScrollArea viewport
    const target = e.target as HTMLElement;
    const isInsideScrollArea = target.closest('[data-radix-scroll-area-viewport]');

    // If inside a scrollable area, don't prevent default and don't zoom
    if (isInsideScrollArea) {
      return;
    }

    e.preventDefault();

    if (!canvasRef.current) return;

    setViewState(currentViewState => {
      const rect = canvasRef.current!.getBoundingClientRect();
      const zoomFactor = 1.1;
      const newZoom = e.deltaY < 0 ? currentViewState.zoom * zoomFactor : currentViewState.zoom / zoomFactor;
      const clampedZoom = Math.max(0.5, Math.min(3, newZoom));

      const mousePos = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      const mouseOnCanvasBeforeZoom = {
        x: (mousePos.x - currentViewState.pan.x) / currentViewState.zoom,
        y: (mousePos.y - currentViewState.pan.y) / currentViewState.zoom
      };

      const newPan = {
        x: mousePos.x - mouseOnCanvasBeforeZoom.x * clampedZoom,
        y: mousePos.y - mouseOnCanvasBeforeZoom.y * clampedZoom
      };

      return { zoom: clampedZoom, pan: newPan };
    });
  }, []);

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (contextMenu.show) setContextMenu({ ...contextMenu, show: false });

    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (activePointersRef.current.size >= 2) {
      // A second finger just landed (or a third...): this is a pinch/two-finger
      // gesture now, not a single-finger pan/select/arrow-draw. Cancel those.
      isPanning.current = false;
      setSelectionBox(null);
      if (backdropLongPressTimerRef.current) {
        clearTimeout(backdropLongPressTimerRef.current);
        backdropLongPressTimerRef.current = null;
      }
      if (activePointersRef.current.size === 2 && canvasRef.current) {
        const rect = canvasRef.current.getBoundingClientRect();
        const pts = Array.from(activePointersRef.current.values());
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        const midRel = { x: (pts[0].x + pts[1].x) / 2 - rect.left, y: (pts[0].y + pts[1].y) / 2 - rect.top };
        pinchStateRef.current = {
          initialDistance: dist,
          initialZoom: viewState.zoom,
          initialCanvasAnchor: {
            x: (midRel.x - viewState.pan.x) / viewState.zoom,
            y: (midRel.y - viewState.pan.y) / viewState.zoom,
          },
        };
      }
      return;
    }

    const target = e.target as HTMLElement;
    const isCanvasBackdropClick = target.dataset.isCanvasBackdrop === 'true';

    if (isCanvasBackdropClick) {
      if (!e.ctrlKey && !e.metaKey && !multiSelectMode) {
        setSelectedItemIds([]);
        setSelectedArrowIds([]);
      }
    }

    if (arrowDrawingState.isDrawing) {
      const canvasPos = screenToCanvas({ x: e.clientX, y: e.clientY });
      if (!arrowDrawingState.startPoint) {
        setArrowDrawingState(s => ({ ...s, startPoint: canvasPos }));
        setPreviewArrow({ id: 'preview-arrow', type: 'arrow', start: canvasPos, end: canvasPos, parentId: currentBoardId });
      } else {
        const newArrow: ArrowData = {
          id: nanoid(),
          type: 'arrow',
          start: arrowDrawingState.startPoint,
          end: canvasPos,
          parentId: currentBoardId
        };
        updateState(items, prevArrows => [...prevArrows, newArrow]);
        setArrowDrawingState({ isDrawing: false, startPoint: null });
        setPreviewArrow(null);
      }
      return;
    }

    const isTouch = e.pointerType === 'touch';

    if (isTouch && isCanvasBackdropClick) {
      // No ctrl/cmd key exists on touch: a single-finger drag on empty canvas
      // always pans (marquee-select-by-drag stays mouse-only, see below).
      isPanning.current = true;
      lastPanPoint.current = { x: e.clientX, y: e.clientY };

      backdropLongPressFiredRef.current = false;
      backdropPointerDownPosRef.current = { x: e.clientX, y: e.clientY };
      backdropLastPointerPosRef.current = { x: e.clientX, y: e.clientY };
      backdropLongPressTimerRef.current = setTimeout(() => {
        const moved = Math.hypot(
          backdropLastPointerPosRef.current.x - backdropPointerDownPosRef.current.x,
          backdropLastPointerPosRef.current.y - backdropPointerDownPosRef.current.y
        );
        if (moved <= LONG_PRESS_MOVE_PX && activePointersRef.current.size < 2) {
          backdropLongPressFiredRef.current = true;
          isPanning.current = false;
          setContextMenu({ x: backdropPointerDownPosRef.current.x, y: backdropPointerDownPosRef.current.y, show: true, itemId: undefined });
        }
      }, LONG_PRESS_MS);
      return;
    }

    if (e.button === 0 && !e.metaKey && !e.ctrlKey && isCanvasBackdropClick) {
      const startPoint = { x: e.clientX, y: e.clientY };
      setSelectionBox({ start: startPoint, end: startPoint, visible: true });
      e.stopPropagation();
      return;
    }

    if (e.button === 1 || (e.button === 0 && (e.metaKey || e.ctrlKey))) {
      isPanning.current = true;
      lastPanPoint.current = { x: e.clientX, y: e.clientY };
      e.currentTarget.style.cursor = 'grabbing';
    }
    if (e.button === 2) {
      if (arrowDrawingState.isDrawing) {
        setArrowDrawingState({ isDrawing: false, startPoint: null });
        setPreviewArrow(null);
        e.preventDefault();
        return;
      }
      rightClickDragInfo.current = { isDragging: false };
    }
  };

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (activePointersRef.current.has(e.pointerId)) {
      activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }

    if (activePointersRef.current.size >= 2 && pinchStateRef.current && canvasRef.current) {
      const rect = canvasRef.current.getBoundingClientRect();
      const pts = Array.from(activePointersRef.current.values());
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      const midRel = { x: (pts[0].x + pts[1].x) / 2 - rect.left, y: (pts[0].y + pts[1].y) / 2 - rect.top };
      const { initialDistance, initialZoom, initialCanvasAnchor } = pinchStateRef.current;
      const newZoom = Math.max(0.5, Math.min(3, initialZoom * (dist / initialDistance)));
      setViewState({
        zoom: newZoom,
        pan: {
          x: midRel.x - initialCanvasAnchor.x * newZoom,
          y: midRel.y - initialCanvasAnchor.y * newZoom,
        },
      });
      return;
    }

    backdropLastPointerPosRef.current = { x: e.clientX, y: e.clientY };
    if (backdropLongPressTimerRef.current && Math.hypot(
      e.clientX - backdropPointerDownPosRef.current.x,
      e.clientY - backdropPointerDownPosRef.current.y
    ) > LONG_PRESS_MOVE_PX) {
      clearTimeout(backdropLongPressTimerRef.current);
      backdropLongPressTimerRef.current = null;
    }

    if (selectionBox?.visible) {
      setSelectionBox(sb => sb ? { ...sb, end: { x: e.clientX, y: e.clientY } } : null);
      return;
    }
    if (isPanning.current) {
      const dx = e.clientX - lastPanPoint.current.x;
      const dy = e.clientY - lastPanPoint.current.y;
      lastPanPoint.current = { x: e.clientX, y: e.clientY };
      setViewState(vs => ({ ...vs, pan: { x: vs.pan.x + dx, y: vs.pan.y + dy } }));
    }
    if (e.buttons === 2 && !rightClickDragInfo.current.isDragging) {
      rightClickDragInfo.current.isDragging = true;
    }
    if (arrowDrawingState.isDrawing && arrowDrawingState.startPoint && previewArrow) {
      const canvasPos = screenToCanvas({ x: e.clientX, y: e.clientY });
      setPreviewArrow({ ...previewArrow, end: canvasPos });
    }
  };

  const handlePointerUp = (e: PointerEvent<HTMLDivElement>) => {
    activePointersRef.current.delete(e.pointerId);
    if (activePointersRef.current.size < 2) {
      pinchStateRef.current = null;
    }
    if (backdropLongPressTimerRef.current) {
      clearTimeout(backdropLongPressTimerRef.current);
      backdropLongPressTimerRef.current = null;
    }

    if (selectionBox?.visible) {
      const startCanvas = screenToCanvas(selectionBox.start);
      const endCanvas = screenToCanvas(selectionBox.end);

      const selectionRect = {
        x: Math.min(startCanvas.x, endCanvas.x),
        y: Math.min(startCanvas.y, endCanvas.y),
        width: Math.abs(startCanvas.x - endCanvas.x),
        height: Math.abs(startCanvas.y - endCanvas.y),
      };

      const newlySelectedItems = filteredItems.filter(item => {
        const itemRect = { x: item.position.x, y: item.position.y, width: item.width, height: 'auto' === item.height ? 100 : item.height };
        return (
          itemRect.x < selectionRect.x + selectionRect.width &&
          itemRect.x + itemRect.width > selectionRect.x &&
          itemRect.y < selectionRect.y + selectionRect.height &&
          itemRect.y + itemRect.height > selectionRect.y
        );
      }).map(item => item.id);

      if (e.ctrlKey || e.metaKey || multiSelectMode) {
        setSelectedItemIds(prevIds => {
          const newIds = new Set(prevIds);
          newlySelectedItems.forEach(id => {
            if (newIds.has(id)) {
              newIds.delete(id);
            } else {
              newIds.add(id);
            }
          });
          return Array.from(newIds);
        });
      } else {
        setSelectedItemIds(newlySelectedItems);
        setSelectedArrowIds([]); // Clear arrow selection on new area selection unless ctrl is held
      }
      setSelectionBox(null);
    }
    isPanning.current = false;
    e.currentTarget.style.cursor = 'grab';

    rightClickDragInfo.current = { isDragging: false };
  };

  const handlePointerCancel = (e: PointerEvent<HTMLDivElement>) => {
    activePointersRef.current.delete(e.pointerId);
    if (activePointersRef.current.size < 2) {
      pinchStateRef.current = null;
    }
    if (backdropLongPressTimerRef.current) {
      clearTimeout(backdropLongPressTimerRef.current);
      backdropLongPressTimerRef.current = null;
    }
    isPanning.current = false;
    setSelectionBox(null);
    rightClickDragInfo.current = { isDragging: false };
  };

  const handleContextMenu = (e: MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();

    if (arrowDrawingState.isDrawing) {
      setArrowDrawingState({ isDrawing: false, startPoint: null });
      setPreviewArrow(null);
    } else {
      const clickedItem = (e.target as HTMLElement).closest('[data-item-id], [data-arrow-id]');
      const itemId = clickedItem ? (clickedItem.getAttribute('data-item-id') || clickedItem.getAttribute('data-arrow-id')) : undefined;

      setContextMenu({ x: e.clientX, y: e.clientY, show: true, itemId: itemId || undefined });
    }
    rightClickDragInfo.current = { isDragging: false };
  };

  const addItem = (type: Extract<CanvasItemType, 'text' | 'image' | 'board' | 'todo' | 'link' | 'title' | 'note'>, position: Point) => {
    let newItem: CanvasItemData;
    const baseItem = {
      id: nanoid(),
      position,
      parentId: currentBoardId,
    };

    if (type === 'todo') {
      newItem = {
        ...baseItem,
        type,
        width: 400,
        height: 600,
        content: 'New Todo List',
        todos: [],
      };
    } else if (type === 'link') {
      newItem = {
        ...baseItem,
        type,
        width: 300,
        height: 52,
        content: 'https://www.google.com',
      };
    } else if (type === 'title') {
      newItem = {
        ...baseItem,
        type,
        width: 500,
        height: 100,
        content: 'New Title',
        fontSize: 48,
        fontWeight: 'bold',
        textAlign: 'center',
        titleShadow: false,
        titleOutline: false
      };
    } else if (type === 'note') {
      newItem = {
        ...baseItem,
        type,
        width: 300,
        height: 300,
        content: '<h1>New Note</h1><p>Double click to edit...</p>',
      };
    } else {
      newItem = {
        ...baseItem,
        type,
        width: type === 'image' || type === 'board' ? 300 : 250,
        height: type === 'image' || type === 'board' ? 200 : 100,
        content: type === 'text' ? 'New Text' : type === 'board' ? 'New Board' : 'https://placehold.net/shape-600x400.png',
        ...(type === 'text' && {
          textAlign: 'left',
          textAligns: ['left'],
          fontSize: 16,
          fontWeight: 'normal',
          fontStyle: 'normal',
          textDecoration: 'none',
        }),
      };
    }
    updateState(prevItems => [...prevItems, newItem], arrows);
    setContextMenu({ ...contextMenu, show: false });

    // Auto-enter edit mode for specific types
    if (['text', 'title', 'link', 'todo', 'note'].includes(type)) {
      setEditingItemId(newItem.id);
    }
  };

  const deleteItem = (itemId: string) => {
    updateState(
      items.filter(item => item.id !== itemId),
      arrows.filter(arrow => arrow.id !== itemId)
    );
    setContextMenu({ ...contextMenu, show: false });
  }

  const handleMoveItem = (targetBoardId: string) => {
    if (!moveDialog.itemId) return;

    const itemId = moveDialog.itemId;
    const targetId = targetBoardId === 'root' ? null : targetBoardId;

    updateState(
      items.map(item => item.id === itemId ? { ...item, parentId: targetId } : item),
      arrows
    );

    setMoveDialog({ show: false, itemId: null });
    toast({ title: "Item moved successfully" });
  };

  const handleContextMenuAction = (action: Extract<CanvasItemType, 'text' | 'image' | 'board' | 'arrow' | 'todo' | 'link' | 'title' | 'note'> | 'delete' | 'enter' | 'edit' | 'move') => {
    const canvasPos = screenToCanvas({ x: contextMenu.x, y: contextMenu.y });

    if (action === 'delete' && contextMenu.itemId) {
      deleteItem(contextMenu.itemId);
      return;
    }
    if (action === 'enter' && contextMenu.itemId) {
      const item = items.find(i => i.id === contextMenu.itemId);
      if (item && item.type === 'board') {
        const newBoard: Board = { id: item.id, name: item.content };
        setBoardStack(stack => [...stack, newBoard]);
        setViewState({ zoom: 1, pan: { x: 0, y: 0 } });
        setHistory([{ items, arrows, settings }]);
        setHistoryIndex(0);
        setSelectedItemIds([]);
        setSelectedArrowIds([]);
      }
      setContextMenu({ ...contextMenu, show: false });
      return;
    }
    if (action === 'edit' && contextMenu.itemId) {
      setEditingItemId(contextMenu.itemId);
      setContextMenu({ ...contextMenu, show: false });
      return;
    }

    if (action === 'move' && contextMenu.itemId) {
      setMoveDialog({ show: true, itemId: contextMenu.itemId });
      setContextMenu({ ...contextMenu, show: false });
      return;
    }

    setContextMenu({ ...contextMenu, show: false });

    if (action === 'arrow') {
      setArrowDrawingState({ isDrawing: true, startPoint: null });
    } else if (action !== 'delete' && action !== 'enter' && action !== 'edit' && action !== 'move') {
      addItem(action, canvasPos);
    }
  };

  const handleDeleteSelected = useCallback(() => {
    const totalSelected = selectedItemIds.length + selectedArrowIds.length;
    if (totalSelected === 0) return;

    if (totalSelected > 1) {
      setDeleteConfirmOpen(true);
    } else {
      confirmDelete();
    }
  }, [selectedItemIds, selectedArrowIds]);

  const confirmDelete = useCallback(() => {
    updateState(
      items.filter(item => !selectedItemIds.includes(item.id)),
      arrows.filter(arrow => !selectedArrowIds.includes(arrow.id))
    );
    const count = selectedItemIds.length + selectedArrowIds.length;
    setSelectedItemIds([]);
    setSelectedArrowIds([]);
    setDeleteConfirmOpen(false);
    toast({ title: `Deleted ${count} item${count > 1 ? 's' : ''}` });
  }, [items, arrows, selectedItemIds, selectedArrowIds, updateState, toast]);

  const handleItemUpdate = (updatedItem: Partial<CanvasItemData> & { id: string }) => {
    updateState(
      items.map(item => item.id === updatedItem.id ? { ...item, ...updatedItem } : item),
      arrows
    );
  };

  const handleItemsUpdate = (updates: (Partial<CanvasItemData> & { id: string })[]) => {
    updateState(
      items.map(item => {
        const update = updates.find(u => u.id === item.id);
        return update ? { ...item, ...update } : item;
      }),
      arrows
    );
  };

  const handleArrowUpdate = (updatedArrow: Partial<ArrowData> & { id: string }) => {
    updateState(
      items,
      arrows.map(arrow => arrow.id === updatedArrow.id ? { ...arrow, ...updatedArrow } : arrow)
    );
  }

  const handleItemClick = (id: string, e: MouseEvent) => {
    e.stopPropagation();
    if (e.ctrlKey || e.metaKey || multiSelectMode) {
      setSelectedItemIds(ids =>
        ids.includes(id) ? ids.filter(i => i !== id) : [...ids, id]
      );
    } else {
      setSelectedArrowIds([]);
      if (!selectedItemIds.includes(id) || selectedItemIds.length > 1) {
        setSelectedItemIds([id]);
      }
    }
  };

  const handleArrowClick = (id: string, e: MouseEvent) => {
    e.stopPropagation();
    if (e.ctrlKey || e.metaKey || multiSelectMode) {
      setSelectedArrowIds(ids =>
        ids.includes(id) ? ids.filter(i => i !== id) : [...ids, id]
      );
    } else {
      setSelectedItemIds([]);
      if (!selectedArrowIds.includes(id) || selectedArrowIds.length > 1) {
        setSelectedArrowIds([id]);
      }
    }
  };

  const handleItemDoubleClick = (item: CanvasItemData) => {
    if (item.type === 'board') {
      const newBoard: Board = { id: item.id, name: item.content };
      setBoardStack(stack => [...stack, newBoard]);
      setViewState({ zoom: 1, pan: { x: 0, y: 0 } });
      setHistory([{ items, arrows, settings }]);
      setHistoryIndex(0);
      setSelectedItemIds([]);
      setSelectedArrowIds([]);
    } else if (item.type === 'note') {
      setEditingNoteId(item.id);
    } else if (item.type === 'text' || item.type === 'todo' || item.type === 'link' || item.type === 'title') {
      setEditingItemId(item.id);
    }
  };

  const navigateToBoard = (boardIndex: number) => {
    setBoardStack(stack => stack.slice(0, boardIndex + 1));
    setViewState({ zoom: 1, pan: { x: 0, y: 0 } });
    setHistory([{ items, arrows, settings }]);
    setHistoryIndex(0);
    setSelectedItemIds([]);
    setSelectedArrowIds([]);
  };

  const handleSettingsChange = (newSettings: Partial<BoardSettings>) => {
    updateState(items, arrows, prevSettings => ({ ...prevSettings, ...newSettings }));
  };

  const handlePaste = useCallback(async (event: ClipboardEvent) => {
    const pastedItems = event.clipboardData?.items;
    if (!pastedItems) return;

    for (let i = 0; i < pastedItems.length; i++) {
      if (pastedItems[i].type.indexOf('image') !== -1) {
        const blob = pastedItems[i].getAsFile();
        if (!blob) continue;

        // Show uploading feedback immediately
        toast({ title: "Uploading image…", duration: 8000 });

        try {
          // Measure dimensions first (needed for canvas item size)
          const tempUrl = URL.createObjectURL(blob);
          const dimensions = await new Promise<{ width: number; height: number }>((resolve) => {
            const img = new Image();
            img.onload = () => {
              const MAX_WIDTH = 400;
              const aspectRatio = img.naturalWidth / img.naturalHeight;
              const w = Math.min(img.naturalWidth, MAX_WIDTH);
              resolve({ width: w, height: w / aspectRatio });
              URL.revokeObjectURL(tempUrl);
            };
            img.onerror = () => { resolve({ width: 300, height: 200 }); URL.revokeObjectURL(tempUrl); };
            img.src = tempUrl;
          });

          // Upload blob directly to Firebase Storage — no base64 round-trip
          const itemId = nanoid();
          const storageRef = ref(storage, `canvas-images/${itemId}/${Date.now()}_paste`);
          const snapshot = await uploadBytes(storageRef, blob);
          const downloadURL = await getDownloadURL(snapshot.ref);

          const canvasCenter = screenToCanvas({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
          const newItem: CanvasItemData = {
            id: itemId,
            type: 'image',
            position: { x: canvasCenter.x - dimensions.width / 2, y: canvasCenter.y - dimensions.height / 2 },
            width: dimensions.width,
            height: dimensions.height,
            content: downloadURL,
            parentId: currentBoardId,
          };
          updateState(prev => [...prev, newItem], arrows);
          toast({ title: "Image pasted successfully!" });
        } catch (error) {
          console.error('Failed to upload pasted image:', error);
          toast({ variant: 'destructive', title: 'Failed to upload image', description: 'Please try again.' });
        }
        return;
      }
    }
  }, [screenToCanvas, toast, currentBoardId, arrows, items, updateState, storage]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (arrowDrawingState.isDrawing) {
          setArrowDrawingState({ isDrawing: false, startPoint: null });
          setPreviewArrow(null);
        }
        setSelectedItemIds([]);
        setSelectedArrowIds([]);
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'z') {
        e.preventDefault();
        if (e.shiftKey) {
          redo();
        } else {
          undo();
        }
      }

      if (e.key === 'Backspace' || e.key === 'Delete') {
        const target = e.target as HTMLElement;
        const isInput = target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable ||
          target.closest('.ql-editor'); // Quill editor check

        if (!isInput) {
          e.preventDefault();
          handleDeleteSelected();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [arrowDrawingState.isDrawing, undo, redo, handleDeleteSelected]);

  useEffect(() => {
    document.addEventListener('paste', handlePaste);
    return () => {
      document.removeEventListener('paste', handlePaste);
    };
  }, [handlePaste]);

  useEffect(() => {
    const root = document.documentElement;
    if (accentColor) {
      root.style.setProperty('--primary', accentColor);
      root.style.setProperty('--accent', accentColor);
      root.style.setProperty('--ring', accentColor);
    }
  }, [accentColor]);

  const handleBoardNameChange = (boardId: string, newName: string) => {
    // Update the item content
    handleItemUpdate({ id: boardId, content: newName });

    // Update the boardStack
    setBoardStack(stack => stack.map(b => b.id === boardId ? { ...b, name: newName } : b));

    setEditingBoardId(null);
  };

  const handleTodoDragStart = (sourceListId: string, todo: TodoListItem) => {
    setDraggedTodo({ sourceListId, todo });
  };

  const handleTodoDrop = (targetListId: string, targetTodoId?: string) => {
    if (!draggedTodo) return;

    const { sourceListId, todo } = draggedTodo;

    // Prevent dropping on the same list if just reordering
    if (sourceListId === targetListId && !targetTodoId) return;

    updateState(prevItems => {
      let newItems = [...prevItems];

      // Remove from source list
      const sourceListIndex = newItems.findIndex(item => item.id === sourceListId);
      if (sourceListIndex !== -1) {
        const sourceList = { ...newItems[sourceListIndex] };
        sourceList.todos = (sourceList.todos || []).filter(t => t.id !== todo.id);
        newItems[sourceListIndex] = sourceList;
      }

      // Add to target list
      const targetListIndex = newItems.findIndex(item => item.id === targetListId);
      if (targetListIndex !== -1) {
        const targetList = { ...newItems[targetListIndex] };
        let targetTodos = [...(targetList.todos || [])];

        if (targetTodoId) {
          // Insert at a specific position
          const dropIndex = targetTodos.findIndex(t => t.id === targetTodoId);
          if (dropIndex !== -1) {
            targetTodos.splice(dropIndex, 0, todo);
          } else {
            targetTodos.push(todo); // Fallback
          }
        } else {
          // Add to the end
          targetTodos.push(todo);
        }

        targetList.todos = targetTodos;
        newItems[targetListIndex] = targetList;
      }

      return newItems;
    }, arrows);

    setDraggedTodo(null);
    setDropTargetId(null);
  };

  const handleExport = () => {
    const dataToExport = {
      items,
      arrows,
      settings,
    };
    const jsonString = JSON.stringify(dataToExport, null, 2);
    const blob = new Blob([jsonString], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'isogrid-export.json';
    a.click();
    URL.revokeObjectURL(url);
    toast({ title: 'Exported successfully!' });
  };

  const handleImportClick = () => {
    importInputRef.current?.click();
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const content = e.target?.result as string;
        const data = JSON.parse(content);
        if (Array.isArray(data.items) && Array.isArray(data.arrows)) {
          const newSettings = data.settings || INITIAL_SETTINGS;
          updateState(data.items, data.arrows, newSettings);
          toast({ title: 'Import successful!' });
          // Reset board stack to root after import
          setBoardStack([ROOT_BOARD]);
          setViewState({ zoom: 1, pan: { x: 0, y: 0 } });
        } else {
          throw new Error('Invalid file format');
        }
      } catch (error) {
        toast({
          variant: 'destructive',
          title: 'Import failed',
          description: error instanceof Error ? error.message : 'Could not read the file.',
        });
      } finally {
        // Reset the file input value to allow re-importing the same file
        if (importInputRef.current) {
          importInputRef.current.value = '';
        }
      }
    };
    reader.readAsText(file);
  };

  const handleSignOut = async () => {
    try {
      await signOut(auth);
      router.push('/');
    } catch (error: any) {
      toast({
        variant: 'destructive',
        title: 'Sign-out failed',
        description: error.message,
      });
    }
  };


  const scaledGridSize = GRID_SIZE * viewState.zoom;

  const gridColorValue = gridColor ? hexToRgba(gridColor, gridOpacity) : `hsl(var(--muted-foreground) / ${gridOpacity})`;

  // Radial-gradient dots need a soft feather at the edge of the color stop, otherwise
  // the circle is rasterized with a hard 1px cutoff and looks jagged/pixelated.
  const gridBackgroundImage = gridStyle === 'dots'
    ? `radial-gradient(${gridColorValue} ${gridThickness}px, transparent ${gridThickness + 1}px)`
    : `linear-gradient(${gridColorValue} ${gridThickness}px, transparent ${gridThickness}px), linear-gradient(90deg, ${gridColorValue} ${gridThickness}px, transparent ${gridThickness}px)`;

  const gridStyleProps: React.CSSProperties = {
    backgroundImage: gridBackgroundImage,
    backgroundSize: `${scaledGridSize}px ${scaledGridSize}px`,
    backgroundPosition: `${viewState.pan.x % scaledGridSize}px ${viewState.pan.y % scaledGridSize}px`,
  };

  const getCursor = () => {
    if (arrowDrawingState.isDrawing) return 'crosshair';
    if (selectionBox?.visible) return 'crosshair';
    return 'grab';
  }

  const handleCanvasClick = (e: MouseEvent<HTMLDivElement>) => {
    // A long-press on empty canvas already opened the context menu for this
    // gesture; don't let the browser's synthesized tap-click immediately close it.
    if (backdropLongPressFiredRef.current) {
      backdropLongPressFiredRef.current = false;
      return;
    }
    if (contextMenu.show) {
      setContextMenu({ ...contextMenu, show: false });
    }
  };

  const selectedItems = items.filter(item => selectedItemIds.includes(item.id));

  if (isLoading || (!currentUser && !isGuest)) {
    return (
      <main className="w-screen h-screen flex items-center justify-center bg-background">
        <Loader2 className="w-8 h-8 animate-spin text-primary" />
      </main>
    );
  }

  return (
    <main
      className="w-screen h-screen overflow-hidden bg-background relative flex flex-col"
      style={canvasBackgroundColor ? { backgroundColor: canvasBackgroundColor } : undefined}
      onDragOver={(e) => {
        if (draggedTodo) e.preventDefault();
      }}
      onDrop={() => {
        setDraggedTodo(null);
        setDropTargetId(null);
      }}
    >
      <input
        type="file"
        ref={importInputRef}
        className="hidden"
        accept=".json"
        onChange={handleFileChange}
      />
      <div
        ref={canvasRef}
        className="w-full flex-1 isogrid-canvas"
        style={{ cursor: getCursor(), touchAction: 'none' }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onContextMenu={handleContextMenu}
        onClick={handleCanvasClick}
        onWheel={handleWheel}
      >
        <div data-is-canvas-backdrop="true" className="absolute inset-0 w-full h-full" />
        {showGrid && (
          <div
            data-is-canvas-backdrop="true"
            className="fixed inset-0 w-full h-full pointer-events-none"
            style={gridStyleProps}
          />
        )}

        <div
          data-is-canvas-backdrop="true"
          className="w-full h-full relative"
          style={{ transform: `translate(${viewState.pan.x}px, ${viewState.pan.y}px) scale(${viewState.zoom})`, transformOrigin: '0 0' }}
        >
          <svg
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: '100%',
              height: '100%',
              pointerEvents: 'none',
              overflow: 'visible',
            }}
          >
            <defs>
              <marker
                id="arrowhead"
                markerWidth="10"
                markerHeight="7"
                refX="10"
                refY="3.5"
                orient="auto"
              >
                <polygon points="0 0, 10 3.5, 0 7" fill="hsl(var(--primary))" />
              </marker>
            </defs>

            {previewArrow && (
              <line
                x1={previewArrow.start.x}
                y1={previewArrow.start.y}
                x2={previewArrow.end.x}
                y2={previewArrow.end.y}
                stroke="hsl(var(--primary))"
                strokeWidth="2"
                markerEnd="url(#arrowhead)"
              />
            )}
            {filteredArrows.map(arrow => (
              <InteractiveArrow
                key={arrow.id}
                arrow={arrow}
                zoom={viewState.zoom}
                onUpdate={handleArrowUpdate}
                onClick={(e) => handleArrowClick(arrow.id, e)}
                isSelected={selectedArrowIds.includes(arrow.id)}
              />
            ))}
          </svg>

          {filteredItems.map(item => (
            <CanvasItem
              key={item.id}
              item={item}
              zoom={viewState.zoom}
              gridSize={GRID_SIZE}
              snapToGrid={snapToGrid}
              onUpdate={handleItemUpdate}
              onClick={(e) => handleItemClick(item.id, e)}
              onDoubleClick={() => handleItemDoubleClick(item)}
              onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); setContextMenu({ x: e.clientX, y: e.clientY, show: true, itemId: item.id }) }}
              isSelected={selectedItemIds.includes(item.id)}
              isEditing={editingItemId === item.id}
              onEditEnd={() => setEditingItemId(null)}
              onTodoDragStart={handleTodoDragStart}
              onTodoDrop={handleTodoDrop}
              isDropTarget={dropTargetId === item.id}
              onDragEnter={() => draggedTodo && draggedTodo.sourceListId !== item.id && setDropTargetId(item.id)}
              onDragLeave={() => setDropTargetId(null)}
              settings={settings}
              onTextareaFocus={setActiveTextarea}
              isGuest={isGuest}
            />
          ))}
        </div>

      </div>
      <div
        className="absolute inset-0 pointer-events-none"
        style={{ boxShadow: `inset 0 0 10vw 5vw hsl(0 0% 0% / ${vignetteIntensity})` }}
      />
      {selectionBox && selectionBox.visible && <SelectionBox start={selectionBox.start} end={selectionBox.end} />}

      <MoveToBoardDialog
        isOpen={moveDialog.show}
        onClose={() => setMoveDialog({ show: false, itemId: null })}
        onMove={handleMoveItem}
        boards={items.filter(item => item.type === 'board').map(b => ({ id: b.id, name: b.content, parentId: b.parentId }))}
        currentBoardId={currentBoardId}
        movingItemId={moveDialog.itemId}
      />

      {/* User Greeting */}
      <div className="absolute top-8 left-8 z-10 text-white font-bold text-3xl">
        {currentUser?.displayName
          ? `Hi ${currentUser.displayName.split(' ')[0]}`
          : currentUser?.email
            ? `Welcome ${currentUser.email.split('@')[0]}`
            : 'Welcome'}
      </div>

      {/* Top Right Navbar */}
      <div className="absolute top-4 right-4 z-10 p-1 rounded-lg bg-background/80 backdrop-blur-sm flex items-center gap-1">
        <div className="flex items-center text-sm text-foreground px-2">
          {boardStack.map((board, index) => (
            <div key={board.id} className="flex items-center space-x-2">
              {index > 0 && <ChevronRight className="w-4 h-4 text-muted-foreground" />}

              {editingBoardId === board.id ? (
                <Input
                  type="text"
                  defaultValue={board.name}
                  autoFocus
                  onBlur={(e) => handleBoardNameChange(board.id, e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleBoardNameChange(board.id, e.currentTarget.value);
                    if (e.key === 'Escape') setEditingBoardId(null);
                  }}
                  className="h-auto p-0 text-sm bg-transparent border-primary"
                />
              ) : (
                <Button
                  variant="link"
                  className="p-0 h-auto text-sm focus-visible:ring-0 focus-visible:ring-offset-0"
                  onClick={() => navigateToBoard(index)}
                  onDoubleClick={() => {
                    if (board.id !== 'root') {
                      setEditingBoardId(board.id);
                    }
                  }}
                >
                  {board.id === 'root' ? <Home className="w-4 h-4" /> : board.name}
                </Button>
              )}
            </div>
          ))}
        </div>

        <Button
          variant="ghost"
          size="icon"
          onClick={() => setMultiSelectMode(v => !v)}
          title="Multi-select (for touch: tap adds/removes instead of replacing selection)"
          className={cn(multiSelectMode && 'bg-primary text-primary-foreground')}
        >
          <MousePointerClick className="w-5 h-5" />
        </Button>

        <Popover>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="icon">
              <Cog className="w-5 h-5" />
            </Button>
          </PopoverTrigger>
          <PopoverContent className="min-w-[20rem] max-w-md max-h-[70vh] overflow-y-auto" style={{ width: 'auto' }}>
            <div className="space-y-4">
              <div className="space-y-4">
                <SettingsPopover
                  settings={settings}
                  onSettingsChange={handleSettingsChange}
                  zoom={viewState.zoom}
                  onZoomChange={handleZoom}
                  onExport={handleExport}
                  onImport={handleImportClick}
                  onSignOut={handleSignOut}
                  isGuest={isGuest}
                />
              </div>
            </div>
          </PopoverContent>
        </Popover>
      </div>
      {contextMenu.show && <ContextMenu x={contextMenu.x} y={contextMenu.y} onAction={handleContextMenuAction} isItemMenu={!!contextMenu.itemId} itemType={allCanvasItems.find(i => i.id === contextMenu.itemId)?.type} accentColor={accentColor} />}
      {(selectedItems.length > 0 || activeTextarea) && (
        <FormattingToolbar
          items={selectedItems}
          onUpdate={handleItemsUpdate}
          activeTextarea={activeTextarea}
          onTextareaUpdate={handleItemUpdate}
          onBlur={() => setActiveTextarea(null)}
        />
      )}
      {editingNoteId && (
        <NoteEditor
          initialContent={items.find(i => i.id === editingNoteId)?.content || ''}
          initialTitle={items.find(i => i.id === editingNoteId)?.noteTitle || 'Untitled Note'}
          initialBackgroundColor={items.find(i => i.id === editingNoteId)?.backgroundColor}
          onSave={(content, title) => {
            handleItemUpdate({ id: editingNoteId, content, noteTitle: title });
            // Don't close immediately on auto-save? The interface has a Close button now.
            // Wait, handleBack calls onClose. Auto-save calls onSave but we shouldn't close.
            // The prop is onSave, inside NoteEditor it calls it for auto-save.
            // We need to keep editingNoteId active.
          }}
          onBackgroundColorChange={(backgroundColor) => {
            handleItemUpdate({ id: editingNoteId, backgroundColor });
          }}
          onClose={() => setEditingNoteId(null)}
        />
      )}

      <AlertDialog open={deleteConfirmOpen} onOpenChange={setDeleteConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Are you sure?</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete {selectedItemIds.length + selectedArrowIds.length} item{selectedItemIds.length + selectedArrowIds.length > 1 ? 's' : ''} from your canvas. This action can be undone with Ctrl+Z.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={confirmDelete}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </main>
  );
}
