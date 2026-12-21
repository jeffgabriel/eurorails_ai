const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const HtmlWebpackPlugin = require('html-webpack-plugin');
const webpack = require('webpack');

// Store original NODE_ENV for client code
const originalNodeEnv = process.env.NODE_ENV || 'development';
// Map 'test' to 'development' for webpack mode (webpack only accepts 'development', 'production', or 'none')
const webpackMode = originalNodeEnv === 'test' ? 'development' : originalNodeEnv;

// Content hash of every file under public/assets, keyed by its URL path
// (e.g. "/assets/map.png"). The client adds it to art URLs as ?v=<hash> so the
// server can cache art for a year; see src/client/utils/assetUrl.ts.
function hashAssets(dir, urlPrefix, versions = {}) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const filePath = path.join(dir, entry.name);
    const urlPath = `${urlPrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      hashAssets(filePath, urlPath, versions);
    } else if (entry.isFile()) {
      versions[urlPath] = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex').slice(0, 12);
    }
  }
  return versions;
}
const assetVersions = hashAssets(path.resolve(__dirname, 'public/assets'), '/assets');

module.exports = {
  mode: webpackMode,
  entry: './src/client/index.tsx',
  output: {
    path: path.resolve(__dirname, 'dist/client'),
    filename: '[name].[contenthash].js',
    publicPath: '/',
    clean: true,
  },
  optimization: {
    splitChunks: {
      chunks: 'all',
      cacheGroups: {
        phaser: {
          test: /[\\/]node_modules[\\/]phaser[\\/]/,
          name: 'phaser',
          chunks: 'all',
          priority: 20,
          enforce: true,
        },
        vendor: {
          test: /[\\/]node_modules[\\/](?!phaser)[\\/]/,
          name: 'vendors',
          chunks: 'all',
          priority: 10,
        },
      },
    },
  },
  module: {
    rules: [
      {
        test: /\.tsx?$/,
        loader: 'ts-loader',
        exclude: [
          /node_modules/,
          /src\/client_backup_/
        ],
        options: {
          configFile: 'tsconfig.webpack.json',
          transpileOnly: true,
          experimentalWatchApi: true
        }
      },
      {
        test: /\.css$/,
        exclude: /lobby\/index\.css$/,
        use: ['style-loader', 'css-loader', 'postcss-loader'],
      },
      {
        test: /lobby\/index\.css$/,
        use: ['style-loader', 'css-loader'],
      },
      {
        test: /\.(png|svg|jpg|jpeg|gif)$/i,
        type: 'asset/resource',
      },
    ],
  },
  resolve: {
    extensions: ['.tsx', '.ts', '.js'],
  },
  plugins: [
    new HtmlWebpackPlugin({
      template: './src/client/index.html',
      favicon: './public/favicon.png',
    }),
    new webpack.DefinePlugin({
      'process.env.REACT_APP_MOCK_MODE': JSON.stringify(process.env.REACT_APP_MOCK_MODE || 'false'),
      'process.env.REACT_APP_DEV_AUTH': JSON.stringify(process.env.REACT_APP_DEV_AUTH || 'false'),
      'process.env.VITE_API_BASE_URL': JSON.stringify(process.env.VITE_API_BASE_URL || 'http://localhost:3001'),
      'process.env.VITE_SOCKET_URL': JSON.stringify(process.env.VITE_SOCKET_URL || 'http://localhost:3001'),
      'process.env.VITE_DEBUG': JSON.stringify(process.env.VITE_DEBUG || 'false'),
      // Always define NODE_ENV - use originalNodeEnv for client code (preserves 'test' if set),
      // but webpack mode is used for optimization
      'process.env.NODE_ENV': JSON.stringify(originalNodeEnv),
      __ASSET_VERSIONS__: JSON.stringify(assetVersions),
    }),
  ],
  devServer: {
    static: [
      {
        directory: path.join(__dirname, 'public'),
      },
      {
        directory: path.join(__dirname, 'configuration'),
        publicPath: '/configuration',
      },
    ],
    compress: true,
    port: 3000,
    hot: true,
    client: {
      overlay: {
        runtimeErrors: (error) => {
          if (error?.message?.includes('ResizeObserver loop')) return false;
          return true;
        },
      },
    },
    liveReload: true,
    watchFiles: ['src/**/*'],
    historyApiFallback: {
      index: '/',
      rewrites: [
        { from: /^\/lobby/, to: '/' },
        { from: /^\/login/, to: '/' },
        { from: /^\/register/, to: '/' },
        { from: /^\/game\/.*/, to: '/' }
      ]
    },
    proxy: [
      {
        context: ['/api'],
        target: 'http://localhost:3001',
        secure: false,
        changeOrigin: true,
        pathRewrite: { '^/api': '/api' }
      },
      {
        context: ['/socket.io'],
        target: 'http://localhost:3001',
        secure: false,
        changeOrigin: true,
        ws: true
      },
      {
        // Debug viewers. Match whole path segments: a plain '/log' prefix also
        // captures '/login', sending its document request to the API server.
        context: (pathname) => /^\/(logs|log|llm)(\/|$)/.test(pathname),
        target: 'http://localhost:3001',
        secure: false,
        changeOrigin: true
      }
    ]
  },
  // Production: write .map files but do not reference them from the scripts, so
  // browsers never download them. Development: fast rebuilds, eval-wrapped modules.
  devtool: originalNodeEnv === 'production' ? 'hidden-source-map' : 'eval-source-map',
  cache: {
    type: 'filesystem',
    buildDependencies: {
      config: [__filename],
    },
  },
}; 