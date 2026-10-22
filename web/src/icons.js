import {
  BarChart3, Book, BookOpen, Box, Briefcase, Building2, Calendar, CheckSquare, Contact, Crown, FileText, Gauge,
  Home, LayoutDashboard, List, Megaphone, Package, Shapes, StickyNote, Tag, TrendingUp, UserPlus, Users,
} from "lucide-react";

const ICONS = {
  "building-2": Building2, contact: Contact, "user-plus": UserPlus, crown: Crown, package: Package, box: Box,
  "book-open": BookOpen, tag: Tag, "file-text": FileText, list: List, megaphone: Megaphone, users: Users,
  briefcase: Briefcase, "check-square": CheckSquare, calendar: Calendar, "sticky-note": StickyNote, shapes: Shapes,
};

export const objectIcon = (name) => ICONS[name] ?? Book;

export const PAGE_ICONS = {
  "@home": Home, "@calendar": Calendar, "@reports": BarChart3, "@dashboards": LayoutDashboard, "@forecasts": TrendingUp,
  "@setup": Gauge,
};
